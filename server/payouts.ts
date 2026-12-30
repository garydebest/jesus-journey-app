// ---------------------------------------------------------------------------
// Monthly payouts. A completed church debrief records what is owed: $300 CAD to
// a facilitator Gary pays ($200 for a campus debrief), or the movement credit if the movement provided them.
//
// On the 1st, last month's debriefs become one draft invoice for each payee. The
// payee confirms it, confirmed invoices are drafted as one Wise batch, and Gary
// approves that batch in Wise. Nothing in this app can release money.
//
// An invoice moves: draft -> confirmed -> batched -> paid.
// ---------------------------------------------------------------------------
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import type { Church, SurveyWave, WaveCampus } from "@shared/schema";
import { CAMPUS_DEBRIEF_FEE_CENTS, FACILITATOR_FEE_CENTS, gstOn, monthName, normalizeGst, previousMonth, type InvoiceStatus, type InvoiceView } from "@shared/payouts";
import type { PricingRegion } from "./currency";
import { appBaseUrl, internalNotificationsEmail } from "./journeyConfig";
import { layout, type Block } from "./journeyTemplates";
import { sendEmailDetailed } from "./mailer";
import { formatPrice } from "./manualSurvey";
import { withLock } from "./movements";
import { TRAINING_FEES } from "./pricing";
import { localToday, pool } from "./storage";
import { signText } from "./totp";
import * as wise from "./wise";

export class PayoutError extends Error { constructor(public status: number, message: string) { super(message); } }

interface Payee { id: string; kind: "facilitator" | "movement"; ref_id: string; name: string; email: string; contact: string; gst_number: string | null; wise_recipient_id: string | null; wise_recipient_label: string | null; wise_currency: string | null }
interface Invoice { id: string; payee_id: string; month: string; number: string; status: InvoiceStatus; payee_name: string; currency: string; gst_number: string | null; gst_cents: number; confirmed_at: Date | null; batch_id: string | null; attempt: number; wise_transfer_id: string | null; paid_at: Date | null; paid_method: string | null; paid_cad_cents: number | null; created_at: Date; subtotal: number }

const one = async <T>(text: string, values: unknown[] = []): Promise<T | undefined> => (await pool.query(text, values)).rows[0];
const all = async <T>(text: string, values: unknown[] = []): Promise<T[]> => (await pool.query(text, values)).rows;
async function transaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const out = await fn(c); await c.query("COMMIT"); return out; } catch (err) { await c.query("ROLLBACK"); throw err; } finally { c.release(); }
}
const PAYEE = `SELECT p.*, COALESCE(m.name, a.name) AS name, COALESCE(m.leader_email, NULLIF(a.notice_email, ''), a.email) AS email, COALESCE(m.leader_name, a.name) AS contact
  FROM payout_payees p LEFT JOIN movements m ON p.kind = 'movement' AND m.id = p.ref_id LEFT JOIN admin_users a ON p.kind = 'facilitator' AND a.id = p.ref_id`;
const INVOICE = "SELECT i.*, (SELECT COALESCE(sum(amount_cents), 0)::int FROM payout_items x WHERE x.invoice_id = i.id) AS subtotal FROM payout_invoices i";
const getPayee = (id: string) => one<Payee>(`${PAYEE} WHERE p.id = $1`, [id]);
const totalOf = (i: Invoice) => i.subtotal + i.gst_cents;

// ---- Email ----------------------------------------------------------------------
/** Sends at most once per key; a failed send can be tried again with the same key. */
async function send(key: string, to: string, subject: string, name: string, blocks: Block[]): Promise<boolean> {
  try {
    const claimed = await pool.query(`INSERT INTO payout_emails (idempotency_key, recipient) VALUES ($1, $2)
      ON CONFLICT (idempotency_key) DO UPDATE SET status = 'pending', error = NULL WHERE payout_emails.status = 'failed' RETURNING 1`, [key, to]);
    if (!claimed.rowCount) return false;
    const { html, text } = layout(subject, subject, `Hello ${name.trim().split(/\s+/)[0] || "there"},`, blocks, ["Gary Best", "Jesus Journey"]);
    const sent = await sendEmailDetailed({ to, subject, html, text });
    await pool.query("UPDATE payout_emails SET status = $2, error = $3 WHERE idempotency_key = $1", [key, sent.status === "sent" ? "sent" : "failed", sent.status === "sent" ? null : String(sent.error ?? "").slice(0, 300)]);
    return sent.status === "sent";
  } catch (err: any) { console.error("[payout-email]", err?.message ?? err); return false; }
}
export const tellGary = (key: string, subject: string, text: string, link?: { label: string; href: string }) => send(`gary:${key}`, internalNotificationsEmail(), `[Jesus Journey] ${subject}`, "Gary",
  [{ kind: "p", text }, { kind: "button", label: link?.label ?? "Open Payouts", href: link?.href ?? `${appBaseUrl()}/#/admin/payouts` }]);

// ---- Recording what is owed ----------------------------------------------------
/** Remembers who led the orientation, so a church served by two people is checked before anyone is paid. */
export async function recordOrientation(waveId: string, adminId: string | null) {
  await pool.query("INSERT INTO payout_orientations (wave_id, admin_id) VALUES ($1, $2) ON CONFLICT (wave_id) DO UPDATE SET admin_id = EXCLUDED.admin_id", [waveId, adminId]);
}

async function payeeId(kind: Payee["kind"], refId: string): Promise<string> {
  return (await one<{ id: string }>("INSERT INTO payout_payees (id, kind, ref_id) VALUES ($1, $2, $3) ON CONFLICT (kind, ref_id) DO UPDATE SET ref_id = EXCLUDED.ref_id RETURNING id", [randomUUID(), kind, refId]))!.id;
}

/** A campus debrief is its own payout item. Main debriefs use the survey's ID. */
export const campusItemId = (site: WaveCampus) => `campus:${site.id}`;

/** Called before a main debrief, or one campus's debrief, is saved as complete. Safe to repeat. Nothing is owed when Gary leads it himself. */
export async function recordEarning(wave: SurveyWave, church: Church, site?: WaveCampus) {
  const adminId = church.assignedAdminId;
  if (!adminId) return;
  const person = await one<{ role: string; name: string }>("SELECT role, name FROM admin_users WHERE id = $1", [adminId]);
  if (!person || person.role === "owner") return;
  const provided = await all<{ id: string; region: PricingRegion; currency: string; member: boolean }>(`SELECT m.id, m.region, m.currency,
      EXISTS (SELECT 1 FROM movement_churches mc WHERE mc.church_id = $2 AND mc.movement_id = m.id AND mc.status = 'connected') AS member
    FROM movement_facilitators f JOIN movements m ON m.id = f.movement_id WHERE f.admin_id = $1`, [adminId, church.id]);
  const movement = provided.find((m) => m.member);
  const orientation = await one<{ admin_id: string | null }>("SELECT admin_id FROM payout_orientations WHERE wave_id = $1", [wave.id]);
  const held = site ? (provided.length ? "A movement provided this facilitator, and no movement credit has been agreed for campus debriefs." : null)
    : !orientation ? "The app has no record of who led the orientation."
    : orientation.admin_id !== adminId ? "Someone else led the orientation."
    : provided.length && !movement ? "This facilitator was provided by a movement, but the church is not connected to that movement." : null;
  const payee = movement ? await payeeId("movement", movement.id) : await payeeId("facilitator", adminId);
  const cents = movement ? TRAINING_FEES[movement.region].credit * 100 : site ? CAMPUS_DEBRIEF_FEE_CENTS : FACILITATOR_FEE_CENTS, currency = movement?.currency ?? "cad";
  const itemId = site ? campusItemId(site) : wave.id, label = site ? `${church.name}, ${site.name} campus debrief` : church.name;
  const added = await pool.query(`INSERT INTO payout_items (wave_id, payee_id, admin_id, church_name, amount_cents, currency, held_reason) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (wave_id) DO NOTHING`, [itemId, payee, adminId, label, cents, currency, held]);
  if (added.rowCount && held) void tellGary(`held:${itemId}`, `Please check a payout for ${label}`, `${person.name} completed the debrief, and ${formatPrice(cents, currency)} would be owed. ${held} Approve or remove it in Payouts.`);
}

/** Called before a debrief is marked not complete. Refuses once the payee has confirmed the invoice. */
export async function withdrawEarning(waveId: string) {
  await transaction(async (c) => {
    const item = (await c.query("SELECT i.invoice_id, v.status FROM payout_items i LEFT JOIN payout_invoices v ON v.id = i.invoice_id WHERE i.wave_id = $1 FOR UPDATE OF i", [waveId])).rows[0];
    if (!item) return;
    if (item.invoice_id) {
      const status = (await c.query("SELECT status FROM payout_invoices WHERE id = $1 FOR UPDATE", [item.invoice_id])).rows[0].status;
      if (status !== "draft") throw new PayoutError(409, "This debrief is on an invoice the facilitator has confirmed, so it can no longer be undone here.");
    }
    await c.query("DELETE FROM payout_items WHERE wave_id = $1", [waveId]);
    if (item.invoice_id) await c.query("DELETE FROM payout_invoices v WHERE v.id = $1 AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.invoice_id = v.id)", [item.invoice_id]);
  });
}
export async function decideItem(waveId: string, approve: boolean) {
  const done = await pool.query(`UPDATE payout_items SET held_reason = NULL${approve ? "" : ", removed_at = now()"} WHERE wave_id = $1 AND held_reason IS NOT NULL AND removed_at IS NULL AND invoice_id IS NULL`, [waveId]);
  if (!done.rowCount) throw new PayoutError(409, "This payout is no longer waiting for a decision.");
}

// ---- Invoices ---------------------------------------------------------------------
const invoiceLink = (id: string) => `${appBaseUrl()}/#/payout/${id}.${signText(`payout:${id}`)}`;
function invoiceIdFrom(token: string): string {
  const [id, signature = ""] = token.split("."), digest = (s: string) => createHash("sha256").update(s).digest();
  if (!id || !timingSafeEqual(digest(signature), digest(signText(`payout:${id}`)))) throw new PayoutError(404, "This invoice link is not valid. Please use the link in your email.");
  return id;
}

async function draftInvoices(today: string) {
  const month = previousMonth(today);
  // An earlier month left over (for example a held item) is added to this invoice.
  const due = await all<{ payee_id: string }>(`SELECT DISTINCT i.payee_id FROM payout_items i LEFT JOIN survey_waves w ON w.id = i.wave_id
    WHERE i.invoice_id IS NULL AND i.held_reason IS NULL AND i.removed_at IS NULL AND (w.id IS NULL OR w.debrief_completed_at IS NOT NULL)
      AND (i.earned_at AT TIME ZONE 'America/Vancouver')::date < $1::date
      AND NOT EXISTS (SELECT 1 FROM payout_invoices v WHERE v.payee_id = i.payee_id AND v.month = $2)`, [today.slice(0, 7) + "-01", month]);
  for (const { payee_id } of due) {
    const payee = await getPayee(payee_id);
    if (!payee?.email) { await tellGary(`no-payee:${payee_id}:${month}`, "A payout has no payee", "Someone who is owed a payout no longer has an account, so no invoice could be made. Please pay them yourself."); continue; }
    await transaction(async (c) => {
      const id = randomUUID(), number = `JJ-${month}-${id.slice(0, 4).toUpperCase()}`;
      const items = (await c.query(`SELECT i.wave_id, i.currency FROM payout_items i LEFT JOIN survey_waves w ON w.id = i.wave_id WHERE i.payee_id = $1 AND i.invoice_id IS NULL AND i.held_reason IS NULL AND i.removed_at IS NULL
        AND (w.id IS NULL OR w.debrief_completed_at IS NOT NULL) AND (i.earned_at AT TIME ZONE 'America/Vancouver')::date < $2::date FOR UPDATE OF i`, [payee_id, today.slice(0, 7) + "-01"])).rows;
      if (!items.length) return;
      const made = await c.query(`INSERT INTO payout_invoices (id, payee_id, month, number, payee_name, currency, gst_number) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (payee_id, month) DO NOTHING`, [id, payee_id, month, number, payee.name, items[0].currency, payee.gst_number]);
      if (made.rowCount) await c.query("UPDATE payout_items SET invoice_id = $1 WHERE wave_id = ANY($2)", [id, items.map((i) => i.wave_id)]);
    });
  }
}

async function emailDrafts() {
  for (const i of await all<Invoice>(`${INVOICE} WHERE i.status = 'draft' ORDER BY i.created_at`)) {
    const p = await getPayee(i.payee_id);
    if (!p?.email) continue;
    const age = Math.floor((Date.now() - new Date(i.created_at).getTime()) / 86_400_000), day = [10, 3, 0].find((d) => age >= d)!;
    await send(`draft-${day}:${i.id}`, p.email, `${day ? "Reminder: please" : "Please"} confirm your Jesus Journey invoice for ${monthName(i.month)}`, p.contact, [
      { kind: "p", text: `We have prepared an invoice for ${p.name} for ${formatPrice(i.subtotal, i.currency)}. It covers the church debriefs completed in ${monthName(i.month)}.` },
      { kind: "p", text: "Please check it and confirm it. If you are registered for GST/HST, you can add it on the same page. We pay confirmed invoices through Wise." },
      { kind: "booking", label: "Check and confirm invoice", href: invoiceLink(i.id) },
    ]);
    if (wise.isWiseConfigured() && !p.wise_recipient_id) await tellGary(`needs-recipient:${i.payee_id}:${i.month}`, `Choose a Wise account for ${p.name}`, `${p.name} has an invoice, but no Wise account is chosen for this payee. Add them as a recipient in Wise, then choose that recipient in Payouts.`);
  }
}

async function viewOf(i: Invoice): Promise<InvoiceView> {
  const items = await all<{ church_name: string; amount_cents: number; day: string }>("SELECT church_name, amount_cents, to_char(earned_at AT TIME ZONE 'America/Vancouver', 'YYYY-MM-DD') AS day FROM payout_items WHERE invoice_id = $1 ORDER BY earned_at", [i.id]);
  return { id: i.id, number: i.number, month: i.month, status: i.status, payee: i.payee_name, currency: i.currency, items: items.map((x) => ({ church: x.church_name, date: x.day, cents: x.amount_cents })),
    subtotalCents: i.subtotal, gstCents: i.gst_cents, totalCents: totalOf(i), gstNumber: i.gst_number, confirmedAt: i.confirmed_at?.toISOString() ?? null, paidAt: i.paid_at?.toISOString() ?? null };
}
export async function invoiceForToken(token: string): Promise<InvoiceView> {
  const i = await one<Invoice>(`${INVOICE} WHERE i.id = $1`, [invoiceIdFrom(token)]);
  if (!i) throw new PayoutError(404, "This invoice is no longer available. Please write to admin@jesusjourney.life.");
  return viewOf(i);
}
/** `seenCents` is the subtotal the payee was shown, so nobody confirms an amount that has since changed. */
export async function confirmInvoice(token: string, gst: string, seenCents: number): Promise<InvoiceView> {
  const id = invoiceIdFrom(token), gstNumber = gst.trim() ? normalizeGst(gst) : null;
  if (gst.trim() && !gstNumber) throw new PayoutError(400, "Enter your GST/HST number as nine digits, RT and four digits, such as 123456789 RT0001.");
  const confirmed = await transaction(async (c) => {
    const locked = (await c.query("SELECT status, payee_id FROM payout_invoices WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!locked) throw new PayoutError(404, "This invoice is no longer available. Please write to admin@jesusjourney.life.");
    if (locked.status !== "draft") return false;
    const { s } = (await c.query("SELECT COALESCE(sum(amount_cents), 0)::int AS s FROM payout_items WHERE invoice_id = $1", [id])).rows[0];
    if (s !== seenCents) throw new PayoutError(409, "This invoice has changed since you opened it. Please reload the page and check it again.");
    await c.query("UPDATE payout_invoices SET status = 'confirmed', confirmed_at = now(), gst_number = $2, gst_cents = $3 WHERE id = $1", [id, gstNumber, gstNumber ? gstOn(s) : 0]);
    await c.query("UPDATE payout_payees SET gst_number = $2 WHERE id = $1", [locked.payee_id, gstNumber]);
    return true;
  });
  const i = (await one<Invoice>(`${INVOICE} WHERE i.id = $1`, [id]))!;
  if (confirmed && !wise.isWiseConfigured()) void tellGary(`confirmed:${id}`, `${i.payee_name} confirmed an invoice`, `Invoice ${i.number} for ${formatPrice(totalOf(i), i.currency)} is ready to pay. Pay it in Wise, then record it in Payouts.`);
  return viewOf(i);
}

// ---- Wise --------------------------------------------------------------------------
/** The same invoice and attempt always give the same ID, so a repeated request cannot create a second transfer. */
function transactionId(i: Invoice): string {
  const h = createHash("sha256").update(`${i.id}:${i.attempt}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export async function setRecipient(id: string, recipientId: string | null) {
  const r = recipientId ? (await wise.listRecipients()).find((x) => x.id === recipientId) : null;
  if (recipientId && !r) throw new PayoutError(400, "That recipient was not found in Wise.");
  const payee = await one<{ currency: string | null }>("SELECT (SELECT currency FROM payout_items WHERE payee_id = p.id LIMIT 1) AS currency FROM payout_payees p WHERE id = $1", [id]);
  if (!payee) throw new PayoutError(404, "Payee not found.");
  const owed = payee.currency?.toUpperCase();
  if (r && owed && owed !== "CAD" && r.currency !== owed) throw new PayoutError(400, `This payee is paid in ${owed}. Please choose their ${owed} account in Wise.`);
  await pool.query("UPDATE payout_payees SET wise_recipient_id = $2, wise_recipient_label = $3, wise_currency = $4 WHERE id = $1", [id, r?.id ?? null, r?.label ?? null, r?.currency ?? null]);
}

/** Drafts confirmed invoices as one Wise batch. An unfinished batch is always finished before another is started. */
async function buildBatch(): Promise<number> {
  let batch = await one<{ id: string; wise_id: string | null }>("SELECT id, wise_id FROM payout_batches WHERE status = 'building' ORDER BY created_at LIMIT 1");
  if (!batch) {
    batch = await transaction(async (c) => {
      const id = randomUUID();
      await c.query("INSERT INTO payout_batches (id) VALUES ($1)", [id]);
      const claimed = await c.query("UPDATE payout_invoices v SET status = 'batched', batch_id = $1 FROM payout_payees p WHERE p.id = v.payee_id AND p.wise_recipient_id IS NOT NULL AND v.status = 'confirmed'", [id]);
      if (claimed.rowCount) return { id, wise_id: null };
      await c.query("DELETE FROM payout_batches WHERE id = $1", [id]);
      return undefined;
    });
    if (!batch) return 0;
  }
  const wiseId = batch.wise_id ?? await wise.createBatch(`Jesus Journey payouts ${localToday()}`);
  await pool.query("UPDATE payout_batches SET wise_id = $2 WHERE id = $1", [batch.id, wiseId]);
  for (const i of await all<Invoice>(`${INVOICE} WHERE i.batch_id = $1 AND i.wise_transfer_id IS NULL ORDER BY i.number`, [batch.id])) {
    const p = (await getPayee(i.payee_id))!;
    try {
      const transfer = await wise.addTransfer(wiseId, { recipientId: p.wise_recipient_id!, recipientCurrency: p.wise_currency!, currency: i.currency, cents: totalOf(i), reference: i.number.slice(0, 35), transactionId: transactionId(i) });
      await pool.query("UPDATE payout_invoices SET wise_transfer_id = $2 WHERE id = $1", [i.id, transfer]);
    } catch (err) {
      // Only a clear refusal lets the others go ahead. Otherwise the transfer may exist, so the batch stays open and is retried.
      if (!(err instanceof wise.WiseError) || !err.refused) throw err;
      await pool.query("UPDATE payout_invoices SET status = 'confirmed', batch_id = NULL, attempt = attempt + 1 WHERE id = $1", [i.id]);
      await tellGary(`refused:${i.id}:${i.attempt}`, `Wise refused a payout to ${i.payee_name}`, `Invoice ${i.number} was left out of the Wise batch. ${err.message}. Please check this recipient in Wise.`);
    }
  }
  const ready = await all<Invoice>(`${INVOICE} WHERE i.batch_id = $1 ORDER BY i.number`, [batch.id]);
  if (!ready.length) { await pool.query("DELETE FROM payout_batches WHERE id = $1", [batch.id]); return 0; }
  await wise.closeBatch(wiseId);
  await pool.query("UPDATE payout_batches SET status = 'ready' WHERE id = $1", [batch.id]);
  await tellGary(`batch:${batch.id}`, "Payouts are ready for you to approve in Wise", `This batch has ${ready.length} ${ready.length === 1 ? "payment" : "payments"}: ${ready.map((i) => `${i.payee_name} ${formatPrice(totalOf(i), i.currency)}`).join("; ")}. No money moves until you approve and fund it in Wise.`, { label: "Open Wise", href: "https://wise.com/home" });
  return ready.length;
}

async function markPaid(i: Invoice, method: "wise" | "other", cadCents: number | null) {
  const done = await pool.query("UPDATE payout_invoices SET status = 'paid', paid_at = now(), paid_method = $2, paid_cad_cents = $3 WHERE id = $1 AND status = $4", [i.id, method, cadCents, method === "wise" ? "batched" : "confirmed"]);
  if (!done.rowCount) throw new PayoutError(409, "This invoice is not waiting for payment.");
  const p = await getPayee(i.payee_id);
  if (p?.email) await send(`paid:${i.id}:${i.attempt}`, p.email, `Your Jesus Journey payment for ${monthName(i.month)} has been sent`, p.contact, [
    { kind: "p", text: `We have sent ${formatPrice(totalOf(i), i.currency)} for invoice ${i.number}. It may take a few days to reach your account.` },
    { kind: "booking", label: "View invoice", href: invoiceLink(i.id) },
  ]);
}
/** Reads each transfer. Paid ones are watched for 60 days, because a bank can still send the money back. */
async function checkTransfers() {
  for (const i of await all<Invoice>(`${INVOICE} LEFT JOIN payout_batches b ON b.id = i.batch_id WHERE i.wise_transfer_id IS NOT NULL AND ((i.status = 'batched' AND b.status = 'ready') OR (i.status = 'paid' AND i.paid_at > now() - interval '60 days'))`)) {
    const { status, cadCents } = await wise.getTransfer(i.wise_transfer_id!);
    if (status === "outgoing_payment_sent") { if (i.status === "batched") await markPaid(i, "wise", i.currency === "cad" ? totalOf(i) : cadCents); }
    else if (["cancelled", "funds_refunded", "charged_back"].includes(status)) {
      await pool.query("UPDATE payout_invoices SET status = 'confirmed', batch_id = NULL, wise_transfer_id = NULL, paid_at = NULL, paid_method = NULL, paid_cad_cents = NULL, attempt = attempt + 1 WHERE id = $1", [i.id]);
      await tellGary(`returned:${i.id}:${i.attempt}`, `A payout to ${i.payee_name} did not go through`, `Wise reports invoice ${i.number} as ${status.replace(/_/g, " ")}. It is back on the list to be paid and will be in the next batch. If you have already paid it another way, record that in Payouts now.`);
    } else if (status === "bounced_back") await tellGary(`bounced:${i.id}:${i.attempt}`, `A payout to ${i.payee_name} was returned by the bank`, `Please check invoice ${i.number} in Wise. The recipient's bank details may be wrong.`);
  }
}
/** Owner only: paid some other way. */
export async function recordPaid(id: string, cadCents: number | null) {
  const i = await one<Invoice>(`${INVOICE} WHERE i.id = $1`, [id]);
  if (!i || i.status !== "confirmed") throw new PayoutError(409, "Only a confirmed invoice that is not in a Wise batch can be recorded as paid.");
  if (i.currency !== "cad" && !cadCents) throw new PayoutError(400, "Enter what this payment cost in Canadian dollars.");
  await markPaid(i, "other", i.currency === "cad" ? totalOf(i) : cadCents);
}

// ---- Daily run -----------------------------------------------------------------------
const WAIT_UNTIL_DAY = 7;
/** Daily. A batch is drafted once every invoice is confirmed, or from the 7th with those that are. `now` is Gary's button. */
export async function runPayoutSweep(now = false, today = localToday()): Promise<{ drafted: number; errors: string[] }> {
  const result = await withLock("payouts", async () => {
    const errors: string[] = [];
    let drafted = 0;
    const step = async (name: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (err: any) {
        const message = String(err?.message ?? err); errors.push(`${name}: ${message}`); console.error("[payouts]", name, message);
        await tellGary(`failed:${name}:${today}`, "Payouts need attention", `Today's ${name} step did not finish and will be tried again tomorrow. No money has moved. The error was: ${message.slice(0, 200)}`);
      }
    };
    await step("invoice", () => draftInvoices(today));
    await step("email", emailDrafts);
    if (wise.isWiseConfigured()) {
      await step("Wise status", checkTransfers);
      const waiting = (await one<{ n: number }>("SELECT count(*)::int AS n FROM payout_invoices WHERE status = 'draft'"))!.n;
      if (now || !waiting || Number(today.slice(8)) >= WAIT_UNTIL_DAY || await one("SELECT 1 FROM payout_batches WHERE status = 'building'")) await step("Wise batch", async () => { drafted = await buildBatch(); });
    }
    return { drafted, errors };
  });
  return result ?? { drafted: 0, errors: ["Payouts are already being updated. Please try again in a minute."] };
}

// ---- Admin ---------------------------------------------------------------------------
export async function adminPayouts() {
  const [items, payees, invoices, totals] = await Promise.all([
    all<any>(`SELECT i.wave_id AS "id", i.church_name AS "church", i.amount_cents AS "cents", i.currency, i.held_reason AS "held", to_char(i.earned_at AT TIME ZONE 'America/Vancouver', 'YYYY-MM-DD') AS "date", COALESCE(m.name, a.name) AS "payee"
      FROM payout_items i JOIN payout_payees p ON p.id = i.payee_id LEFT JOIN movements m ON p.kind = 'movement' AND m.id = p.ref_id LEFT JOIN admin_users a ON p.kind = 'facilitator' AND a.id = p.ref_id
      WHERE i.invoice_id IS NULL AND i.removed_at IS NULL ORDER BY i.earned_at`),
    all<Payee>(`${PAYEE} ORDER BY name`),
    all<Invoice>(`${INVOICE} ORDER BY i.month DESC, i.payee_name LIMIT 200`),
    all<any>(`SELECT to_char(v.paid_at AT TIME ZONE 'America/Vancouver', 'YYYY-MM') AS "month", v.payee_name AS "payee", v.currency, sum(v.gst_cents)::int AS "gstCents", sum(v.paid_cad_cents)::int AS "cadCents",
        sum((SELECT COALESCE(sum(amount_cents), 0) FROM payout_items x WHERE x.invoice_id = v.id))::int AS "feeCents"
      FROM payout_invoices v WHERE v.status = 'paid' GROUP BY 1, 2, 3 ORDER BY 1 DESC, 2`),
  ]);
  return { wiseConnected: wise.isWiseConfigured(), items, invoices: await Promise.all(invoices.map(viewOf)), totals,
    payees: payees.map((p) => ({ id: p.id, name: p.name, kind: p.kind, gstNumber: p.gst_number, wiseRecipientId: p.wise_recipient_id, wiseRecipient: p.wise_recipient_label })) };
}
/** What a movement leader sees about its own credits. */
export const creditsFor = async (movementId: string) => (await all<Invoice>(`${INVOICE} JOIN payout_payees p ON p.id = i.payee_id WHERE p.kind = 'movement' AND p.ref_id = $1 ORDER BY i.month DESC`, [movementId]))
  .map((i) => ({ month: i.month, totalCents: totalOf(i), currency: i.currency, status: i.status }));
