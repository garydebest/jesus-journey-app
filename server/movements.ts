// ---------------------------------------------------------------------------
// Movements and networks: accounts, codes, church connections, the running
// total, and what happens when a cycle ends. Routes are in movementRoutes.ts.
//
// A cycle moves: pending_payment -> open -> ended (invoice) -> released,
// or open -> short (fewer than three churches) -> open again (extended) or
// refund_requested -> refunded.
// Gary can start a pilot from pending_payment: churches join and are counted, and
// paying opens the full cycle with them in it. An unpaid pilot goes back to
// pending_payment when it ends, and its combined totals are deleted.
// ---------------------------------------------------------------------------
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { sql } from "drizzle-orm";
import type { Church, ResponseRow } from "@shared/schema";
import {
  EXTENSION_MONTHS, FIRST_CYCLE_MONTHS, LATER_CYCLE_MONTHS, MOVEMENT_MIN_CHURCHES, addDays, addMonths, cycleEnd, invitationEmail, longDate,
  movementBalance, normalizeMovementCode, type CycleView, type MovementPdfKind, type MovementView, type movementSignupSchema, type pilotMovementSchema, type movementLeaderSchema,
} from "@shared/movements";
import { isDemoChurch } from "@shared/surveyAccess";
import type { z } from "zod";
import { REGION_CURRENCY, regionForCountry, type PricingRegion } from "./currency";
import { appBaseUrl, bookingConfig, internalNotificationsEmail } from "./journeyConfig";
import { layout, type Block } from "./journeyTemplates";
import { sendEmailDetailed } from "./mailer";
import { formatPrice } from "./manualSurvey";
import { addToRunningTotal, saveMovementReports } from "./movementReport";
import { MOVEMENT_FEES } from "./pricing";
import { db, localToday, pool, storage } from "./storage";
import { createCheckoutSession, createDraftInvoice, refundPartOfCheckout, retrieveCheckoutSession, retrieveInvoice, sendInvoice, voidInvoice } from "./stripe";

export class MovementError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }

export interface Movement {
  id: string; name: string; country: string; region: PricingRegion; currency: string; leader_name: string; leader_email: string; password_hash: string;
  expected_churches: number; code: string | null; facilitator_id: string | null; stripe_customer_id: string | null;
}
export interface Cycle {
  id: string; movement_id: string; number: number; status: CycleView["status"]; starts_on: string; ends_on: string; extended: boolean; setup_cents: number; currency: string;
  checkout_session_id: string | null; paid_at: Date | null; running_total: unknown; finished_count: number; respondent_total: number; church_count: number | null;
  balance_cents: number | null; invoice_id: string | null; invoice_url: string | null; balance_paid_at: Date | null;
  report_path: string | null; review_path: string | null; facilitator_path: string | null; themes_path: string | null;
  ended_at: Date | null; released_at: Date | null; debrief_booked_at: string | null; debrief_completed_at: Date | null; refunded_cents: number | null;
}
const CYCLE_COLUMNS = "id, movement_id, number, status, starts_on, ends_on, extended, setup_cents, currency, checkout_session_id, paid_at, finished_count, respondent_total, church_count, balance_cents, invoice_id, invoice_url, balance_paid_at, report_path, review_path, facilitator_path, themes_path, ended_at, released_at, debrief_booked_at, debrief_completed_at, refunded_cents";

const one = async <T>(text: string, values: unknown[] = []): Promise<T | undefined> => (await pool.query(text, values)).rows[0];
const all = async <T>(text: string, values: unknown[] = []): Promise<T[]> => (await pool.query(text, values)).rows;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");

export const getMovement = (id: string) => one<Movement>("SELECT * FROM movements WHERE id = $1", [id]);
export const getMovementByEmail = (email: string) => one<Movement>("SELECT * FROM movements WHERE leader_email = $1", [email.trim().toLowerCase()]);
export const getCycle = (id: string) => one<Cycle>(`SELECT ${CYCLE_COLUMNS} FROM movement_cycles WHERE id = $1`, [id]);
const cyclesOf = (movementId: string) => all<Cycle>(`SELECT ${CYCLE_COLUMNS} FROM movement_cycles WHERE movement_id = $1 ORDER BY number`, [movementId]);
/** The paid or pilot cycle churches can still join. */
const joinableCycle = (movementId: string) => one<Cycle>(`SELECT ${CYCLE_COLUMNS} FROM movement_cycles WHERE movement_id = $1 AND status IN ('open', 'pilot') AND ends_on >= $2 ORDER BY number LIMIT 1`, [movementId, localToday()]);

// ---- Sign-in ----------------------------------------------------------------
const SESSION_DAYS = 14;
export async function createMovementSession(movementId: string): Promise<string> {
  const token = newToken();
  await pool.query("DELETE FROM movement_sessions WHERE created_at < now() - make_interval(days => $1)", [SESSION_DAYS]);
  await pool.query("INSERT INTO movement_sessions (token_hash, movement_id) VALUES ($1, $2)", [hash(token), movementId]);
  return token;
}
export const movementForSession = (token: string) => one<Movement>(
  "SELECT m.* FROM movement_sessions s JOIN movements m ON m.id = s.movement_id WHERE s.token_hash = $1 AND s.created_at > now() - make_interval(days => $2)", [hash(token), SESSION_DAYS]);
export const endMovementSession = (token: string) => pool.query("DELETE FROM movement_sessions WHERE token_hash = $1", [hash(token)]);

const NO_ACCOUNT_HASH = bcrypt.hashSync(randomUUID(), 10);
export async function checkMovementPassword(email: string, password: string): Promise<Movement | null> {
  const m = await getMovementByEmail(email);
  const ok = await bcrypt.compare(password, m?.password_hash ?? NO_ACCOUNT_HASH);
  return m && ok ? m : null;
}
export async function requestMovementReset(email: string) {
  const m = await getMovementByEmail(email);
  if (!m) return;
  const token = newToken();
  await pool.query("DELETE FROM movement_tokens WHERE movement_id = $1", [m.id]);
  await pool.query("INSERT INTO movement_tokens (token_hash, movement_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [hash(token), m.id]);
  await mail(m, `reset:${hash(token)}`, m.leader_email, "Choose a new password for your movement dashboard", m.leader_name, [
    { kind: "p", text: "Use this link within one hour to choose a new password." },
    { kind: "booking", label: "Choose a new password", href: `${appBaseUrl()}/#/movement/reset/${token}` },
    { kind: "p", text: "If you did not ask for this, you can ignore this email. Your password has not changed." },
  ]);
}
export async function completeMovementReset(token: string, password: string) {
  if (password.length < 8 || password.length > 200) throw new MovementError(400, "Password must be at least 8 characters.");
  const passwordHash = await bcrypt.hash(password, 10);
  const used = await one<{ movement_id: string }>("DELETE FROM movement_tokens WHERE token_hash = $1 AND expires_at > now() RETURNING movement_id", [hash(token)]);
  if (!used) throw new MovementError(400, "This link has expired or has already been used. Please ask for a new one.");
  await pool.query("UPDATE movements SET password_hash = $2 WHERE id = $1", [used.movement_id, passwordHash]);
  await pool.query("DELETE FROM movement_sessions WHERE movement_id = $1", [used.movement_id]);
}

// ---- Email --------------------------------------------------------------------
/** Sends at most once per key. A failed send can be tried again with the same key. */
async function mail(m: Movement, key: string, to: string, subject: string, greetName: string, blocks: Block[]): Promise<boolean> {
  const idempotencyKey = `${m.id}:${key}:${to.toLowerCase()}`;
  try {
    const claimed = await pool.query(`INSERT INTO movement_emails (idempotency_key, movement_id, recipient) VALUES ($1, $2, $3)
      ON CONFLICT (idempotency_key) DO UPDATE SET status = 'pending', error = NULL WHERE movement_emails.status = 'failed' RETURNING 1`, [idempotencyKey, m.id, to]);
    if (!claimed.rowCount) return false;
    const { html, text } = layout(subject, subject, `Hello ${greetName},`, blocks, ["Gary Best", "Jesus Journey"]);
    const sent = await sendEmailDetailed({ to, subject, html, text });
    await pool.query("UPDATE movement_emails SET status = $2, error = $3 WHERE idempotency_key = $1", [idempotencyKey, sent.status === "sent" ? "sent" : "failed", sent.status === "sent" ? null : String(sent.error ?? "").slice(0, 300)]);
    return sent.status === "sent";
  } catch (err: any) { console.error("[movement-email]", err?.message ?? err); return false; }
}
const dashboardButton = (label = "Open your movement dashboard"): Block => ({ kind: "booking", label, href: `${appBaseUrl()}/#/movement` });
const toLeader = (m: Movement, key: string, subject: string, blocks: Block[]) => mail(m, key, m.leader_email, subject, m.leader_name, blocks);
const toGary = (m: Movement, key: string, subject: string, text: string) => mail(m, `internal:${key}`, internalNotificationsEmail(), `[Jesus Journey] ${subject} — ${m.name}`, "Gary",
  [{ kind: "p", text }, { kind: "button", label: "Open Admin", href: `${appBaseUrl()}/#/admin` }]);

// ---- Sign-up and setup fee ----------------------------------------------------
export async function createMovement(input: z.infer<typeof movementSignupSchema>): Promise<Movement> {
  if (input.startsOn < localToday()) throw new MovementError(400, "Choose a start date that has not already passed.");
  // Without its code, a pilot movement signing up again would get a second, empty record.
  if (!(await getMovementByEmail(input.leaderEmail)) && await one("SELECT 1 FROM movements m JOIN movement_cycles c ON c.movement_id = m.id WHERE lower(m.name) = lower($1) AND c.status = 'pilot'", [input.name])) {
    throw new MovementError(409, "A movement with this name already has a pilot. Enter its movement code to continue with it, or write to admin@jesusjourney.life.");
  }
  const region = regionForCountry(input.country), id = randomUUID();
  const created = await one<Movement>(`INSERT INTO movements (id, name, country, region, currency, leader_name, leader_email, password_hash, expected_churches)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (leader_email) DO NOTHING RETURNING *`,
  [id, input.name, input.country, region, REGION_CURRENCY[region], input.leaderName, input.leaderEmail, await bcrypt.hash(input.password, 10), input.expectedChurches]);
  if (!created) throw new MovementError(409, "A movement account with this email already exists. Please sign in instead.", "MOVEMENT_EMAIL_EXISTS");
  await addCycle(created, 1, input.startsOn);
  return created;
}
async function addCycle(m: Movement, number: number, startsOn: string): Promise<Cycle> {
  const row = await one<Cycle>(`INSERT INTO movement_cycles (id, movement_id, number, starts_on, ends_on, setup_cents, currency) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (movement_id, number) DO UPDATE SET number = EXCLUDED.number RETURNING ${CYCLE_COLUMNS}`,
  [randomUUID(), m.id, number, startsOn, cycleEnd(startsOn, number === 1 ? FIRST_CYCLE_MONTHS : LATER_CYCLE_MONTHS), MOVEMENT_FEES[m.region].setup * 100, m.currency]);
  return row!;
}

const awaitingSetup = (c: Cycle) => c.status === "pending_payment" || c.status === "pilot";
const NEXT_CYCLE_OPENS_DAYS = 60;
/** The next cycle can be started from 60 days before the current one ends, once that one was not refunded. */
function nextCycleStart(cycles: Cycle[]): string | null {
  const last = cycles.at(-1), today = localToday();
  if (!last || awaitingSetup(last) || last.status === "short" || last.status === "refund_requested") return null;
  if (last.status === "refunded") return today;
  if (last.status === "open" && (last.finished_count < MOVEMENT_MIN_CHURCHES || addDays(today, NEXT_CYCLE_OPENS_DAYS) < last.ends_on)) return null;
  const after = addDays(last.ends_on, 1);
  return after > today ? after : today;
}
export async function startNextCycle(m: Movement): Promise<Cycle> {
  const cycles = await cyclesOf(m.id), waiting = cycles.find(awaitingSetup);
  if (waiting) return waiting;
  const startsOn = nextCycleStart(cycles);
  if (!startsOn) throw new MovementError(409, "Your next cycle can be started from 60 days before this one ends.");
  return addCycle(m, cycles.length + 1, startsOn);
}

/** The Stripe page for the setup fee. Reuses an open page, so a movement cannot pay twice. Returns null if it is already paid. */
export async function openSetupCheckout(m: Movement, cycleId: string, origin: string): Promise<string | null> {
  const cycle = await getCycle(cycleId);
  if (!cycle || cycle.movement_id !== m.id) throw new MovementError(404, "Cycle not found.");
  if (!awaitingSetup(cycle)) return null;
  if (cycle.checkout_session_id) {
    const session = await retrieveCheckoutSession(cycle.checkout_session_id);
    if (session.payment_status === "paid") { await recordSetupPayment(session); return null; }
    if (session.status === "complete") throw new MovementError(409, "Your payment is still being processed. Please check again in a few minutes.");
    if (session.status === "open" && session.url) return session.url;
  }
  const session = await createCheckoutSession({
    amountCents: cycle.setup_cents, currency: cycle.currency, productName: "Jesus Journey movement setup", productDescription: `${m.name}, cycle ${cycle.number}`,
    successUrl: `${origin}/#/movement?checkout=success`, cancelUrl: `${origin}/#/movement?checkout=cancelled`,
    customerEmail: m.leader_email, metadata: { movementCycleId: cycle.id }, saveCustomer: true,
  });
  await pool.query("UPDATE movement_cycles SET checkout_session_id = $2 WHERE id = $1", [cycle.id, session.id]);
  return session.url ?? null;
}

const CODE_CHARS = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
async function setNewCode(movementId: string, onlyIfMissing: boolean): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const code = "MOVE-" + Array.from({ length: 6 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join("");
    try { await pool.query(`UPDATE movements SET code = $2 WHERE id = $1 ${onlyIfMissing ? "AND code IS NULL" : ""}`, [movementId, code]); return; } catch (err: any) { if (err?.code !== "23505") throw err; }
  }
  throw new Error("A unique movement code could not be made");
}
export async function replaceCode(m: Movement) {
  if (!m.code) throw new MovementError(409, "The movement receives its code once the setup fee is paid.");
  await setNewCode(m.id, false);
}

/** Called from the Stripe webhook and again when the dashboard loads. Safe to repeat. */
export async function recordSetupPayment(session: any): Promise<void> {
  if (session?.payment_status !== "paid") return;
  const cycle = await one<Cycle>(`SELECT ${CYCLE_COLUMNS} FROM movement_cycles WHERE checkout_session_id = $1`, [String(session.id)]);
  if (!cycle || !awaitingSetup(cycle)) return;
  if (Number(session.amount_subtotal) !== cycle.setup_cents || String(session.currency).toLowerCase() !== cycle.currency) {
    console.error(`Movement cycle ${cycle.id}: paid session ${session.id} does not match the setup fee; not activating`);
    return;
  }
  const customer = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
  await activateCycle(cycle, "stripe", customer);
}
/** Owner only: the setup fee was paid some other way. */
export async function markSetupPaid(cycleId: string) {
  const cycle = await getCycle(cycleId);
  if (!cycle || !awaitingSetup(cycle)) throw new MovementError(409, "This cycle is not waiting for payment.");
  await activateCycle(cycle, "other", null);
}
async function activateCycle(cycle: Cycle, method: string, customerId: string | null) {
  // The full length runs from payment if the chosen start date has already passed.
  // A pilot keeps its start date, so its churches stay in the cycle, and still gets the full length from payment.
  const today = localToday(), pilot = cycle.status === "pilot", startsOn = pilot || cycle.starts_on >= today ? cycle.starts_on : today;
  const endsOn = cycleEnd(pilot ? today : startsOn, cycle.number === 1 ? FIRST_CYCLE_MONTHS : LATER_CYCLE_MONTHS);
  const updated = await pool.query("UPDATE movement_cycles SET status = 'open', paid_at = now(), payment_method = $2, starts_on = $3, ends_on = $4 WHERE id = $1 AND status = $5", [cycle.id, method, startsOn, endsOn, cycle.status]);
  if (!updated.rowCount) return;
  if (customerId) await pool.query("UPDATE movements SET stripe_customer_id = $2 WHERE id = $1", [cycle.movement_id, customerId]);
  await setNewCode(cycle.movement_id, true);
  const m = (await getMovement(cycle.movement_id))!;
  void toLeader(m, `ready:${cycle.id}`, `Your movement code for ${m.name}`, [
    { kind: "p", text: `Thank you. ${m.name}'s setup fee is paid, and your cycle runs from ${longDate(startsOn)} to ${longDate(endsOn)}.${pilot ? " Your pilot churches are already part of it, and your code has not changed." : ""}` },
    { kind: "strong-p", text: `Your movement code:| ${m.code}` },
    { kind: "p", text: "Give this code to the churches you choose. They enter it when they sign up. Your dashboard has an invitation link and an email you can copy. If a church already has a Jesus Journey account, send us its name and we will connect it after the church confirms." },
    dashboardButton(),
  ]);
  void toGary(m, `ready:${cycle.id}`, "Movement setup paid", `${m.leader_name} (${m.leader_email}) set up ${m.name}. It expects ${m.expected_churches} churches. The cycle runs ${longDate(startsOn)} to ${longDate(endsOn)}.`);
}

/** Owner only: gives the movement its code before it pays, so a few churches can go first. */
export async function startPilot(cycleId: string, passwordToken?: string) {
  const today = localToday(), endsOn = cycleEnd(today, FIRST_CYCLE_MONTHS);
  const done = await pool.query("UPDATE movement_cycles SET status = 'pilot', starts_on = $2, ends_on = $3 WHERE id = $1 AND number = 1 AND status = 'pending_payment'", [cycleId, today, endsOn]);
  if (!done.rowCount) throw new MovementError(409, "A pilot can be started only before the first setup fee is paid.");
  const cycle = (await getCycle(cycleId))!;
  await setNewCode(cycle.movement_id, true);
  const m = (await getMovement(cycle.movement_id))!, fee = formatPrice(cycle.setup_cents, m.currency);
  void toLeader(m, `pilot:${cycle.id}:${today}`, `Your pilot code for ${m.name}`, [
    { kind: "p", text: `Your Jesus Journey pilot is ready. A few of your churches can take part before ${m.name} pays its setup fee.` },
    { kind: "strong-p", text: `Your movement code:| ${m.code}` },
    { kind: "p", text: "Give this code to your pilot churches. They enter it when they sign up. Each one pays the standard price and receives its own reports. If a church already has a Jesus Journey account, send us its name before it opens its survey, and we will connect it after the church confirms." },
    { kind: "p", text: `When you are ready to invite the rest of your churches, pay the setup fee of ${fee} plus any tax from your dashboard. Your pilot churches will count in your movement report. If the fee is not paid by ${longDate(endsOn)}, the pilot ends and its combined totals are deleted.` },
    ...(passwordToken ? [{ kind: "p", text: `Sign in with this email address, ${m.leader_email}. First, choose a password. This link works once, for 14 days.` } as Block,
      { kind: "booking", label: "Choose your password", href: `${appBaseUrl()}/#/movement/reset/${passwordToken}` } as Block] : [dashboardButton()]),
  ]);
}
export async function createPilotMovement(input: z.infer<typeof pilotMovementSchema>): Promise<Movement> {
  const m = await createMovement({ ...input, password: newToken(), startsOn: localToday() }), token = newToken();
  await pool.query("INSERT INTO movement_tokens (token_hash, movement_id, expires_at) VALUES ($1, $2, now() + interval '14 days')", [hash(token), m.id]);
  await startPilot((await cyclesOf(m.id))[0].id, token);
  return m;
}
const CHOOSE_PASSWORD_DAYS = 14;
/** Sign-up with an existing movement code. Pilot churches know the code too, so it never gives access by itself:
 *  the recorded leader gets a password link, and anyone else is passed to Gary. */
export async function continuePilot(input: z.infer<typeof movementSignupSchema>): Promise<string> {
  const m = await one<Movement>("SELECT * FROM movements WHERE code = $1", [normalizeMovementCode(input.pilotCode ?? "")]);
  if (!m) throw new MovementError(400, "We don't recognise that movement code. Check it, or leave it blank if your movement has not had a pilot.");
  if (m.leader_email === input.leaderEmail) void requestMovementReset(m.leader_email).catch((err) => console.error("[movement-reset]", err?.message ?? err));
  else void toGary(m, `leader-request:${input.leaderEmail}:${localToday()}`, "Someone asked to continue a movement pilot", `${input.leaderName} (${input.leaderEmail}) signed up with this movement's code. The leader on record is ${m.leader_name} (${m.leader_email}). If this person should lead the movement, open Movements in Admin and choose Change leader. The code, churches and results stay as they are.`);
  return "Thank you. Your movement keeps the same code and pilot churches. If this email address belongs to the movement's leader on our records, we have sent it a link to choose a password. Then sign in and pay the setup fee. If not, we will check your request and write to you. No payment has been taken.";
}
/** Owner only. The code, churches and results stay with the movement. */
export async function changeLeader(m: Movement, input: z.infer<typeof movementLeaderSchema>) {
  const token = newToken(), unusable = await bcrypt.hash(newToken(), 10);
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE movements SET leader_name = ${input.leaderName}, leader_email = ${input.leaderEmail}, password_hash = ${unusable} WHERE id = ${m.id}`);
      await tx.execute(sql`DELETE FROM movement_sessions WHERE movement_id = ${m.id}`);
      await tx.execute(sql`DELETE FROM movement_tokens WHERE movement_id = ${m.id}`);
      await tx.execute(sql`INSERT INTO movement_tokens (token_hash, movement_id, expires_at) VALUES (${hash(token)}, ${m.id}, now() + make_interval(days => ${CHOOSE_PASSWORD_DAYS}))`);
    });
  } catch (err: any) {
    if ((err?.code ?? err?.cause?.code) === "23505") throw new MovementError(409, "That email address already belongs to another movement account.");
    throw err;
  }
  void toLeader((await getMovement(m.id))!, `leader:${hash(token)}`, `You now lead ${m.name} on Jesus Journey`, [
    { kind: "p", text: `You can now sign in to ${m.name}'s movement dashboard with this email address. Its code, churches and results have not changed.` },
    { kind: "p", text: `First, choose a password. This link works once, for ${CHOOSE_PASSWORD_DAYS} days.` },
    { kind: "booking", label: "Choose your password", href: `${appBaseUrl()}/#/movement/reset/${token}` },
  ]);
}
/** An unpaid pilot has ended. Its combined totals go, and the movement can still pay for a cycle later. */
async function endPilot(m: Movement, cycle: Cycle) {
  if (cycle.checkout_session_id) await recordSetupPayment(await retrieveCheckoutSession(cycle.checkout_session_id));
  const ended = await db.transaction(async (tx) => {
    const done = await tx.execute(sql`UPDATE movement_cycles SET status = 'pending_payment', running_total = NULL, finished_count = 0, respondent_total = 0 WHERE id = ${cycle.id} AND status = 'pilot' AND ends_on < ${localToday()}`);
    if (done.rowCount) await tx.execute(sql`DELETE FROM movement_surveys WHERE cycle_id = ${cycle.id}`);
    return !!done.rowCount;
  });
  if (!ended) return;
  await toLeader(m, `pilot-ended:${cycle.id}:${cycle.ends_on}`, `${m.name}'s pilot has ended`, [
    { kind: "p", text: "The setup fee was not paid, so the pilot has ended and its combined totals have been deleted. Each church keeps its own reports." },
    { kind: "p", text: "You can still start a full cycle at any time by paying the setup fee from your dashboard. Your movement code will then work again." }, dashboardButton(),
  ]);
  await toGary(m, `pilot-ended:${cycle.id}:${cycle.ends_on}`, "Movement pilot ended without payment", "The combined totals were deleted. Each church keeps its own reports.");
}

// ---- Connecting churches --------------------------------------------------------
export async function movementForCode(raw: string): Promise<Movement> {
  const m = await one<Movement>("SELECT * FROM movements WHERE code = $1", [normalizeMovementCode(raw)]);
  if (!m) throw new MovementError(400, "We couldn't find that movement code. Please check it with your movement, or leave it blank.", "MOVEMENT_CODE");
  if (!(await joinableCycle(m.id))) throw new MovementError(400, "This movement isn't accepting churches right now. Please check with your movement, or leave the code blank.", "MOVEMENT_CODE");
  return m;
}
async function afterConnect(m: Movement, church: Church, how: string) {
  if (m.facilitator_id) await pool.query("UPDATE churches SET assigned_admin_id = $2 WHERE id = $1 AND assigned_admin_id IS NULL", [church.id, m.facilitator_id]);
  const key = `joined:${church.id}:${Date.now()}`;
  void toLeader(m, key, `${church.name} has joined ${m.name}`, [{ kind: "p", text: `${church.name} is now connected to your Jesus Journey cycle.` }, dashboardButton()]);
  void toGary(m, key, `${church.name} joined`, `${church.name} ${how}.`);
}
export async function connectNewChurch(m: Movement, church: Church) {
  await pool.query("INSERT INTO movement_churches (church_id, movement_id, status, connected_at) VALUES ($1, $2, 'connected', now())", [church.id, m.id]);
  await afterConnect(m, church, "entered the movement code when it signed up");
}

/** Gary connects an existing church. Nothing takes effect until its account holder confirms. */
export async function inviteExistingChurch(m: Movement, churchId: string): Promise<{ emailed: boolean }> {
  const church = await storage.getChurchById(churchId);
  if (!church || isDemoChurch(church.id)) throw new MovementError(404, "Church not found.");
  if (!(await joinableCycle(m.id))) throw new MovementError(409, "This movement has no open cycle to join.");
  const token = newToken();
  const saved = await pool.query(`INSERT INTO movement_churches (church_id, movement_id, status, confirm_hash, confirm_expires_at) VALUES ($1, $2, 'pending', $3, now() + interval '30 days')
    ON CONFLICT (church_id) DO UPDATE SET confirm_hash = EXCLUDED.confirm_hash, confirm_expires_at = EXCLUDED.confirm_expires_at
    WHERE movement_churches.status = 'pending' AND movement_churches.movement_id = EXCLUDED.movement_id RETURNING 1`, [church.id, m.id, hash(token)]);
  if (!saved.rowCount) throw new MovementError(409, "This church already belongs to a movement, or is waiting to confirm another one.");
  const emailed = await mail(m, `confirm:${hash(token)}`, church.primaryContactEmail, `Please confirm your connection with ${m.name}`, church.primaryContactName, [
    { kind: "p", text: `${m.name} has asked us to connect your church to its Jesus Journey cycle. If you agree, combined totals from your next survey will be added to one overall movement report.` },
    { kind: "p", text: "Your movement will see that your church took part and how many people responded. It will not see your church's reports. If it provides your facilitator, that person must keep your results confidential, and you may ask for someone from outside the movement. Once your survey closes, its totals cannot be removed from that cycle." },
    { kind: "booking", label: "Confirm connection", href: `${appBaseUrl()}/#/church/movement/${token}` },
    { kind: "p", text: "If you do not wish to take part, you do not need to do anything." },
  ]);
  return { emailed };
}
export async function describeConfirmation(token: string): Promise<{ churchName: string; movementName: string } | null> {
  const r = await one<any>(`SELECT c.name AS church, m.name AS movement FROM movement_churches mc JOIN churches c ON c.id = mc.church_id JOIN movements m ON m.id = mc.movement_id
    WHERE mc.confirm_hash = $1 AND mc.status = 'pending' AND mc.confirm_expires_at > now()`, [hash(token)]);
  return r ? { churchName: r.church, movementName: r.movement } : null;
}
export async function confirmConnection(token: string): Promise<{ movementName: string }> {
  const row = await one<{ church_id: string; movement_id: string }>(`UPDATE movement_churches SET status = 'connected', connected_at = now(), confirm_hash = NULL, confirm_expires_at = NULL
    WHERE confirm_hash = $1 AND status = 'pending' AND confirm_expires_at > now() RETURNING church_id, movement_id`, [hash(token)]);
  if (!row) throw new MovementError(400, "This link has expired or has already been used. Please contact admin@jesusjourney.life.");
  const m = (await getMovement(row.movement_id))!, church = await storage.getChurchById(row.church_id);
  if (church) await afterConnect(m, church, "confirmed its connection");
  return { movementName: m.name };
}
export async function removeChurch(movementId: string, churchId: string) {
  await db.transaction(async (tx) => {
    // Closing locks the same survey rows, so a survey is either counted first or removed first.
    const surveys = await tx.execute(sql`SELECT s.cycle_id, c.status FROM movement_surveys s LEFT JOIN movement_cycles c ON c.id = s.cycle_id WHERE s.church_id = ${churchId} AND s.movement_id = ${movementId} FOR UPDATE OF s`);
    if (surveys.rows.some((r) => r.cycle_id && ["open", "pilot", "short", "ended"].includes(String(r.status)))) throw new MovementError(409, "This church has already closed its survey, so its totals are part of this cycle and it cannot be removed.");
    const gone = await tx.execute(sql`DELETE FROM movement_churches WHERE church_id = ${churchId} AND movement_id = ${movementId}`);
    if (!gone.rowCount) throw new MovementError(404, "That church isn't part of this movement.");
    await tx.execute(sql`DELETE FROM movement_surveys WHERE church_id = ${churchId} AND movement_id = ${movementId} AND cycle_id IS NULL`);
    await tx.execute(sql`UPDATE churches SET assigned_admin_id = NULL WHERE id = ${churchId} AND assigned_admin_id = (SELECT facilitator_id FROM movements WHERE id = ${movementId})`);
  });
}
/** Sets the facilitator for member churches that have none, or that had the movement's previous one. */
export async function setMovementFacilitator(m: Movement, adminId: string | null) {
  await pool.query("UPDATE movements SET facilitator_id = $2 WHERE id = $1", [m.id, adminId]);
  await pool.query(`UPDATE churches SET assigned_admin_id = $2 WHERE id IN (SELECT church_id FROM movement_churches WHERE movement_id = $1 AND status = 'connected')
    AND (assigned_admin_id IS NULL OR assigned_admin_id = $3)`, [m.id, adminId, m.facilitator_id]);
}

/** What a church sees about its own movement. */
export async function movementForChurch(churchId: string): Promise<{ name: string; endsOn: string | null } | null> {
  const r = await one<{ id: string; name: string }>("SELECT m.id, m.name FROM movement_churches mc JOIN movements m ON m.id = mc.movement_id WHERE mc.church_id = $1 AND mc.status = 'connected'", [churchId]);
  return r ? { name: r.name, endsOn: (await joinableCycle(r.id))?.ends_on ?? null } : null;
}
/** The movement named on a survey's opening screen, if this survey will be included. */
export async function movementNameForSurvey(waveId: string): Promise<string | null> {
  return (await one<{ name: string }>("SELECT m.name FROM movement_surveys s JOIN movements m ON m.id = s.movement_id WHERE s.wave_id = $1", [waveId]))?.name ?? null;
}

// ---- Counting a survey when it closes --------------------------------------------
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Runs inside closeSurvey's transaction, before the answers are erased. Any failure rolls the close back. */
export async function countInMovement(tx: Tx, waveId: string, churchId: string, churchName: string, rows: ResponseRow[]) {
  const [survey] = (await tx.execute(sql`SELECT movement_id FROM movement_surveys WHERE wave_id = ${waveId} AND cycle_id IS NULL FOR UPDATE`)).rows;
  if (!survey) return;
  const today = localToday();
  const [cycle] = (await tx.execute(sql`SELECT id, running_total FROM movement_cycles WHERE movement_id = ${survey.movement_id} AND status IN ('open', 'pilot') AND starts_on <= ${today} AND ends_on >= ${today} FOR UPDATE`)).rows;
  if (!cycle) return;
  if ((await tx.execute(sql`SELECT 1 FROM movement_surveys WHERE cycle_id = ${cycle.id} AND church_id = ${churchId}`)).rowCount) return; // one survey per church in each cycle
  const total = await addToRunningTotal(cycle.running_total, churchName, rows);
  await tx.execute(sql`UPDATE movement_cycles SET running_total = ${JSON.stringify(total)}::jsonb, finished_count = finished_count + 1, respondent_total = respondent_total + ${rows.length} WHERE id = ${cycle.id}`);
  await tx.execute(sql`UPDATE movement_surveys SET cycle_id = ${cycle.id}, respondent_count = ${rows.length}, added_at = now() WHERE wave_id = ${waveId}`);
}

/** Churches that joined and paid for a survey in this cycle. A multi-site church counts as one. */
async function signedUpCount(cycle: Cycle): Promise<number> {
  const r = await one<{ n: number }>(`SELECT count(DISTINCT church_id)::int AS n FROM (
      SELECT church_id FROM movement_surveys WHERE cycle_id = $1
      UNION
      SELECT w.church_id FROM survey_waves w JOIN movement_churches mc ON mc.church_id = w.church_id AND mc.status = 'connected' AND mc.movement_id = $2
        LEFT JOIN movement_surveys s ON s.wave_id = w.id
        WHERE w.payment_status = 'paid' AND s.cycle_id IS NULL AND (w.status <> 'closed' OR s.wave_id IS NOT NULL)
          AND (w.paid_at::timestamptz AT TIME ZONE 'America/Vancouver')::date BETWEEN $3::date AND $4::date
    ) x`, [cycle.id, cycle.movement_id, cycle.starts_on, cycle.ends_on]);
  return Math.max(r?.n ?? 0, cycle.finished_count);
}

// ---- The end of a cycle -------------------------------------------------------------
/** One worker per cycle at a time, across the daily sweep and dashboard visits. */
const withCycleLock = <T>(cycleId: string, fn: () => Promise<T>) => withLock(`movement-cycle:${cycleId}`, fn);
/** Runs fn if no other server process holds this lock; otherwise returns undefined. */
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [key]);
    if (!rows[0].ok) return undefined;
    try { return await fn(); } finally { await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]); }
  } finally { client.release(); }
}

export const advanceCycle = (cycleId: string) => withCycleLock(cycleId, async () => {
  const today = localToday();
  // Decide the outcome in one statement. A survey closing at midnight re-checks the status after this.
  await pool.query(`UPDATE movement_cycles SET ended_at = now(), status = CASE WHEN finished_count >= $2 THEN 'ended' ELSE 'short' END WHERE id = $1 AND status = 'open' AND ends_on < $3`, [cycleId, MOVEMENT_MIN_CHURCHES, today]);
  let cycle = await getCycle(cycleId);
  if (!cycle) return;
  const m = (await getMovement(cycle.movement_id))!;
  if (cycle.status === "pilot" && cycle.ends_on < today) return endPilot(m, cycle);
  if (cycle.status === "short") {
    const canExtend = extensionEnd(cycle) !== null;
    await toLeader(m, `short:${cycle.id}:${cycle.ends_on}`, `${m.name}'s cycle has ended with fewer than three finished churches`, [
      { kind: "p", text: `Your cycle ended on ${longDate(cycle.ends_on)}. ${cycle.finished_count === 1 ? "One church has" : `${cycle.finished_count || "No"} churches have`} finished, and a movement report needs at least three. Each church keeps its own reports.` },
      { kind: "p", text: canExtend ? "On your dashboard, you can extend the cycle by six months or ask for a refund of your setup fee." : "On your dashboard, you can ask for a refund of your setup fee." },
      dashboardButton(),
    ]);
    await toGary(m, `short:${cycle.id}:${cycle.ends_on}`, "Movement cycle ended short", `Only ${cycle.finished_count} churches finished. The leader has been asked to choose ${canExtend ? "an extension or a refund" : "a refund"}.`);
  }
  if (cycle.status === "refund_requested") await finishRefund(m, cycle);
  if (cycle.status !== "ended") return;

  if (!cycle.report_path) {
    const { running_total } = (await one<any>("SELECT running_total FROM movement_cycles WHERE id = $1", [cycle.id]))!;
    const saved = await saveMovementReports({ ...cycle, running_total }, m.name, today);
    const churches = await signedUpCount(cycle), balance = movementBalance(MOVEMENT_FEES[m.region], churches) * 100;
    // The running total is cleared in the same step that records the saved reports.
    await pool.query(`UPDATE movement_cycles SET report_path = $2, review_path = $3, facilitator_path = $4, themes_path = $5, church_count = $6, balance_cents = $7, running_total = NULL WHERE id = $1`,
      [cycle.id, saved.report, saved.review, saved.facilitator, saved.themes, churches, balance]);
    cycle = (await getCycle(cycle.id))!;
    await toGary(m, `reports:${cycle.id}`, "Movement report ready to check", `The movement report and Facilitator's Report are saved in Admin. ${churches} churches signed up and ${cycle.finished_count} finished. ${balance ? `The balance is ${formatPrice(balance, m.currency)} before tax. The leader sees the report once it is paid.` : "There is no balance, so the leader can see the report now."}`);
  }
  if (!cycle.balance_cents) return release(m, cycle);
  if (!cycle.invoice_url) {
    if (!m.stripe_customer_id) {
      await toGary(m, `manual-invoice:${cycle.id}`, "Movement balance needs an invoice", `The setup fee was not paid through Stripe, so please invoice ${formatPrice(cycle.balance_cents, m.currency)} plus tax yourself, then record the payment in Admin.`);
      return;
    }
    const description = `Jesus Journey movement report balance: ${m.name}, ${cycle.church_count} churches, ${longDate(cycle.starts_on)} to ${longDate(cycle.ends_on)}`;
    if (!cycle.invoice_id) {
      cycle.invoice_id = await createDraftInvoice({ customerId: m.stripe_customer_id, currency: cycle.currency, description, dueDays: 30, metadata: { movementCycleId: cycle.id }, idempotencyKey: `movement-balance-${cycle.id}` });
      await pool.query("UPDATE movement_cycles SET invoice_id = $2 WHERE id = $1", [cycle.id, cycle.invoice_id]);
    }
    const sent = await sendInvoice({ invoiceId: cycle.invoice_id, customerId: m.stripe_customer_id, amountCents: cycle.balance_cents, currency: cycle.currency, description });
    await pool.query("UPDATE movement_cycles SET invoice_url = $2 WHERE id = $1", [cycle.id, sent.url]);
    cycle.invoice_url = sent.url;
    await toLeader(m, `balance:${cycle.id}`, `${m.name}'s movement report is ready`, [
      { kind: "p", text: `Your cycle has ended, and ${cycle.finished_count} churches are in your movement report. ${cycle.church_count} churches signed up, so the balance is ${formatPrice(cycle.balance_cents, m.currency)} plus any tax.` },
      { kind: "p", text: "Your report will appear on your dashboard as soon as the balance is paid." },
      ...(sent.url ? [{ kind: "booking", label: "View and pay invoice", href: sent.url } as Block] : []),
      { kind: "button", label: "Open your movement dashboard", href: `${appBaseUrl()}/#/movement` },
    ]);
  }
  const invoice = await retrieveInvoice(cycle.invoice_id!);
  if (invoice.status === "paid") {
    await pool.query("UPDATE movement_cycles SET balance_paid_at = COALESCE(balance_paid_at, now()) WHERE id = $1", [cycle.id]);
    return release(m, cycle);
  }
  const waiting = Math.floor((Date.now() - new Date(cycle.ended_at!).getTime()) / 86_400_000);
  for (const day of [21, 7]) {
    if (waiting < day) continue;
    await toLeader(m, `balance-reminder-${day}:${cycle.id}`, "Your movement report is waiting", [
      { kind: "p", text: `The balance of ${formatPrice(cycle.balance_cents!, m.currency)} plus any tax is still to be paid. Your movement report will appear on your dashboard once it is.` },
      ...(cycle.invoice_url ? [{ kind: "booking", label: "View and pay invoice", href: cycle.invoice_url } as Block] : []),
    ]);
    break;
  }
});

async function release(m: Movement, cycle: Cycle) {
  const done = await pool.query("UPDATE movement_cycles SET status = 'released', released_at = now() WHERE id = $1 AND status = 'ended' AND report_path IS NOT NULL", [cycle.id]);
  if (!done.rowCount) return;
  await toLeader(m, `released:${cycle.id}`, `Your Jesus Journey movement report is ready`, [
    { kind: "p", text: `${m.name}'s movement report is ready to download from your dashboard. You can also book your two-hour debrief there.` },
    dashboardButton("Download your report"),
  ]);
  await toGary(m, `released:${cycle.id}`, "Movement report released", `${m.leader_name} can now download the movement report and book the debrief.`);
}
/** Owner only: the balance was paid some other way. */
export async function markBalancePaid(cycleId: string) {
  const ok = await withCycleLock(cycleId, async () => {
    const cycle = await getCycle(cycleId);
    if (!cycle || cycle.status !== "ended" || !cycle.report_path) throw new MovementError(409, "This cycle is not waiting for a balance.");
    if (cycle.invoice_id) {
      const invoice = await retrieveInvoice(cycle.invoice_id);
      if (invoice.status === "open") await voidInvoice(cycle.invoice_id);
    }
    await pool.query("UPDATE movement_cycles SET balance_paid_at = COALESCE(balance_paid_at, now()) WHERE id = $1", [cycleId]);
    await release((await getMovement(cycle.movement_id))!, cycle);
    return true;
  });
  if (!ok) throw new MovementError(409, "This cycle is being updated. Please try again in a minute.");
}

/** The new end date if a short cycle may still be extended, once, by six months. */
function extensionEnd(cycle: Cycle): string | null {
  if (cycle.status !== "short" || cycle.extended) return null;
  const end = addMonths(cycle.ends_on, EXTENSION_MONTHS);
  return end > localToday() ? end : null;
}
export async function extendCycle(m: Movement, cycleId: string) {
  const cycle = await getCycle(cycleId), end = cycle?.movement_id === m.id ? extensionEnd(cycle) : null;
  const done = end && await pool.query("UPDATE movement_cycles SET status = 'open', extended = true, ended_at = NULL, ends_on = $2 WHERE id = $1 AND status = 'short' AND NOT extended", [cycleId, end]);
  if (!done || !done.rowCount) throw new MovementError(409, "This cycle cannot be extended.");
  void toGary(m, `extended:${cycleId}`, "Movement cycle extended", `The cycle now ends on ${longDate(end!)}.`);
}
export async function requestRefund(m: Movement, cycleId: string) {
  const claimed = await pool.query("UPDATE movement_cycles SET status = 'refund_requested' WHERE id = $1 AND movement_id = $2 AND status = 'short'", [cycleId, m.id]);
  if (!claimed.rowCount) throw new MovementError(409, "This setup fee cannot be refunded.");
  await withCycleLock(cycleId, async () => finishRefund(m, (await getCycle(cycleId))!));
}
/** A failed refund stays requested: Gary is told, and the daily sweep tries again. */
async function finishRefund(m: Movement, cycle: Cycle) {
  if (cycle.status !== "refund_requested") return;
  try {
    if (!cycle.checkout_session_id || !m.stripe_customer_id) throw new Error("The setup fee was not paid through Stripe.");
    const refund = await refundPartOfCheckout({ sessionId: cycle.checkout_session_id, beforeTaxCents: cycle.setup_cents, idempotencyKey: `movement-refund-${cycle.id}`, metadata: { movementCycleId: cycle.id } });
    await recordRefund(m, cycle, refund.id, refund.amountCents);
  } catch (err: any) {
    console.error("[movement-refund]", cycle.id, err?.message ?? err);
    await toGary(m, `refund-failed:${cycle.id}`, "Movement refund needs your attention", `${m.name} asked for its setup fee back, but the refund could not be made automatically. Please refund it in Stripe, then record it in Admin.`);
  }
}
async function recordRefund(m: Movement, cycle: Cycle, refundId: string, cents: number) {
  await pool.query("UPDATE movement_cycles SET status = 'refunded', refund_id = $2, refunded_cents = $3, running_total = NULL WHERE id = $1", [cycle.id, refundId, cents]);
  await toLeader(m, `refunded:${cycle.id}`, "Your movement setup fee has been refunded", [{ kind: "p", text: `We have refunded ${formatPrice(cents, m.currency)}, including any tax. It can take 5 to 10 business days to appear. The movement's combined totals have been deleted, and each church keeps its own reports.` }]);
  await toGary(m, `refunded:${cycle.id}`, "Movement setup refunded", `${formatPrice(cents, m.currency)} was refunded.`);
}
/** Owner only: the refund was made by hand. */
export async function markRefunded(cycleId: string) {
  const cycle = await getCycle(cycleId);
  if (cycle?.status !== "refund_requested") throw new MovementError(409, "No refund is waiting for this cycle.");
  await recordRefund((await getMovement(cycle.movement_id))!, cycle, "manual", cycle.setup_cents);
}

/** Daily: end finished cycles, follow up balances and refunds, and remind leaders before a cycle ends. */
export async function runMovementSweep(): Promise<{ checked: number; errors: string[] }> {
  const cycles = await all<Cycle>(`SELECT ${CYCLE_COLUMNS} FROM movement_cycles WHERE status IN ('open', 'pilot', 'short', 'ended', 'refund_requested')`);
  const errors: string[] = [], today = localToday();
  for (const cycle of cycles) {
    try {
      await advanceCycle(cycle.id);
      if (!["open", "pilot"].includes(cycle.status) || cycle.ends_on < today) continue;
      const m = (await getMovement(cycle.movement_id))!, day = [14, 60].find((d) => addDays(today, d) >= cycle.ends_on);
      // A reminder that would arrive in the first days of a cycle is of no use.
      if (day && cycle.status === "pilot") await toGary(m, `pilot-ending-${day}:${cycle.id}:${cycle.ends_on}`, "Movement pilot ending soon", `The setup fee has not been paid. The pilot ends on ${longDate(cycle.ends_on)}, and its combined totals are then deleted.`);
      if (day && cycle.status === "pilot") await toLeader(m, `pilot-ending-${day}:${cycle.id}:${cycle.ends_on}`, `${m.name}'s pilot ends on ${longDate(cycle.ends_on)}`, [
        { kind: "p", text: `To keep your pilot churches' combined totals and invite the rest of your churches, pay the setup fee of ${formatPrice(cycle.setup_cents, m.currency)} plus any tax by ${longDate(cycle.ends_on)}. Otherwise the pilot ends and those totals are deleted. Each church keeps its own reports.` },
        dashboardButton(),
      ]);
      else if (day) await toLeader(m, `ending-${day}:${cycle.id}:${cycle.ends_on}`, `${m.name}'s cycle ends on ${longDate(cycle.ends_on)}`, [
        { kind: "p", text: `${cycle.finished_count} ${cycle.finished_count === 1 ? "church has" : "churches have"} finished so far. A church must close its survey by ${longDate(cycle.ends_on)} to be included, and at least three are needed for a report.` },
        dashboardButton("See who has finished"),
      ]);
    } catch (err: any) {
      const message = String(err?.message ?? err);
      errors.push(`${cycle.id}: ${message}`);
      console.error("[movement-sweep]", cycle.id, message);
      const m = await getMovement(cycle.movement_id);
      if (m) await toGary(m, `sweep-failed:${cycle.id}:${today}`, "Movement cycle needs attention", `Today's update for this cycle failed and will be tried again tomorrow. Nothing was lost. The error was: ${message.slice(0, 200)}`);
    }
  }
  return { checked: cycles.length, errors };
}

// ---- Views --------------------------------------------------------------------------
/** Checks Stripe for a payment the webhook has not reported yet. */
export async function refreshPayments(movementId: string) {
  for (const cycle of await cyclesOf(movementId)) {
    try {
      if (awaitingSetup(cycle) && cycle.checkout_session_id) await recordSetupPayment(await retrieveCheckoutSession(cycle.checkout_session_id));
      if (cycle.status === "ended" && cycle.invoice_url) await advanceCycle(cycle.id);
    } catch (err: any) { console.error("[movement-payment-check]", cycle.id, err?.message ?? err); }
  }
}
export async function cycleForInvoice(invoiceId: string) { return one<Cycle>(`SELECT ${CYCLE_COLUMNS} FROM movement_cycles WHERE invoice_id = $1`, [invoiceId]); }

function taggedDebriefUrl(cycleId: string): string | null {
  const url = bookingConfig().debriefUrl;
  if (!url) return null;
  const u = new URL(url); u.searchParams.set("utm_source", "jj-app"); u.searchParams.set("utm_content", `movement:${cycleId}`);
  return u.toString();
}

export async function movementView(m: Movement): Promise<MovementView> {
  const cycles = await cyclesOf(m.id);
  const current = cycles.findLast((c) => c.status !== "pending_payment" && c.starts_on <= localToday()) ?? cycles[0];
  // Never select results here: the leader sees progress only.
  const churches = await all<any>(`SELECT c.id, c.name, mc.status, s.cycle_id, s.respondent_count, w.payment_status, w.status AS wave_status
    FROM movement_churches mc JOIN churches c ON c.id = mc.church_id
    LEFT JOIN LATERAL (SELECT * FROM movement_surveys s WHERE s.church_id = c.id AND s.cycle_id = $2) s ON true
    LEFT JOIN LATERAL (SELECT w.payment_status, w.status FROM survey_waves w WHERE w.church_id = c.id AND w.payment_status = 'paid' AND w.status <> 'closed' ORDER BY w.created_at DESC LIMIT 1) w ON true
    WHERE mc.movement_id = $1 ORDER BY lower(c.name)`, [m.id, current?.id ?? null]);
  const invitationUrl = m.code ? `${appBaseUrl()}/#/church/signup?code=${m.code}` : null;
  const joinable = (c: Cycle) => c.status === "open" || c.status === "pilot", open = cycles.findLast(joinable);
  return {
    id: m.id, name: m.name, leaderName: m.leader_name, leaderEmail: m.leader_email, country: m.country, expectedChurches: m.expected_churches, currency: m.currency,
    code: m.code, invitationUrl, fees: MOVEMENT_FEES[m.region],
    invitation: open && m.code && invitationUrl ? invitationEmail({ name: m.name, leaderName: m.leader_name, code: m.code, invitationUrl, endsOn: (cycles.find(joinable) ?? open).ends_on }) : null,
    churches: churches.map((c) => {
      const counted = !!c.cycle_id;
      return {
        churchId: c.id, name: c.name, responses: counted ? c.respondent_count : null,
        status: c.status === "pending" ? "awaiting_confirmation" as const : counted ? "finished" as const : c.wave_status && c.wave_status !== "not_started" ? "collecting" as const : c.payment_status ? "paid" as const : "joined" as const,
        removable: !(counted && current && ["open", "pilot", "short", "ended"].includes(current.status)),
      };
    }),
    cycles: await Promise.all(cycles.map(async (c): Promise<CycleView> => ({
      id: c.id, number: c.number, status: c.status, startsOn: c.starts_on, endsOn: c.ends_on, extended: c.extended, canExtend: extensionEnd(c) !== null, setupCents: c.setup_cents, currency: c.currency,
      finished: c.finished_count, responses: c.respondent_total, signedUp: c.church_count ?? (c.status === "pending_payment" ? 0 : await signedUpCount(c)), churchCount: c.church_count,
      balanceCents: c.balance_cents, balancePaid: !!c.balance_paid_at, invoiceUrl: c.status === "ended" ? c.invoice_url : null, refundedCents: c.refunded_cents,
      reportReady: c.status === "released", debriefBookedAt: c.debrief_booked_at, debriefCompletedAt: c.debrief_completed_at?.toISOString() ?? null,
      debriefUrl: c.status === "released" && !c.debrief_booked_at && !c.debrief_completed_at ? taggedDebriefUrl(c.id) : null,
    }))),
    canStartNextCycle: nextCycleStart(cycles) !== null,
  };
}
export async function adminMovementList() {
  const list = await all<Movement>("SELECT * FROM movements ORDER BY created_at DESC");
  return Promise.all(list.map(async (m) => ({ ...(await movementView(m)), facilitatorId: m.facilitator_id,
    reportSaved: Object.fromEntries((await cyclesOf(m.id)).map((c) => [c.id, !!c.report_path])) })));
}

export const MOVEMENT_PDFS: Record<MovementPdfKind, { column: "report_path" | "review_path" | "themes_path" | "facilitator_path"; file: string }> = {
  report: { column: "report_path", file: "Movement-Report.pdf" }, review: { column: "review_path", file: "Movement-Survey-Review.pdf" },
  themes: { column: "themes_path", file: "Movement-Comment-Themes.pdf" }, facilitator: { column: "facilitator_path", file: "Movement-Facilitators-Report.pdf" },
};

// ---- Debrief ---------------------------------------------------------------------------
export async function setDebrief(cycleId: string, change: { bookedAt?: string | null; completed?: boolean }): Promise<Movement> {
  const cycle = await getCycle(cycleId);
  if (!cycle || cycle.status !== "released") throw new MovementError(409, "The debrief can be recorded once the report is released.");
  if (change.bookedAt !== undefined) await pool.query("UPDATE movement_cycles SET debrief_booked_at = $2 WHERE id = $1", [cycleId, change.bookedAt]);
  if (change.completed !== undefined) await pool.query("UPDATE movement_cycles SET debrief_completed_at = CASE WHEN $2 THEN COALESCE(debrief_completed_at, now()) END WHERE id = $1", [cycleId, change.completed]);
  return (await getMovement(cycle.movement_id))!;
}
