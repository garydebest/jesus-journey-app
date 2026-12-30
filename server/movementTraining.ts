// A movement's own facilitators: paying for training, and who has been trained.
import { randomUUID } from "node:crypto";
import { TRAINING_MAX_PEOPLE, trainingPrice, type TrainingView } from "@shared/payouts";
import { appBaseUrl } from "./journeyConfig";
import { MovementError, getMovement, type Movement } from "./movements";
import { creditsFor, tellGary } from "./payouts";
import { TRAINING_FEES } from "./pricing";
import { localToday, pool } from "./storage";
import { createCheckoutSession, retrieveCheckoutSession } from "./stripe";

interface Training { id: string; movement_id: string; people: number; amount_cents: number; currency: string; checkout_session_id: string | null; paid_at: Date | null; held_on: string | null }
const all = async <T>(text: string, values: unknown[] = []): Promise<T[]> => (await pool.query(text, values)).rows;

/** Each payment covers one group session. Another can be bought once the paid one has been held. */
export async function openTrainingCheckout(m: Movement, people: number, origin: string): Promise<string | null> {
  if (!Number.isInteger(people) || people < 1 || people > TRAINING_MAX_PEOPLE) throw new MovementError(400, `Choose between 1 and ${TRAINING_MAX_PEOPLE} people.`);
  if (!(await all("SELECT 1 FROM movement_cycles WHERE movement_id = $1 AND paid_at IS NOT NULL", [m.id])).length) throw new MovementError(409, "Training can be booked once the setup fee is paid.");
  await refreshTraining(m.id);
  const rows = await all<Training>("SELECT * FROM movement_trainings WHERE movement_id = $1 ORDER BY created_at DESC", [m.id]);
  if (rows.some((t) => t.paid_at && !t.held_on)) throw new MovementError(409, "Your training session is already paid for. To add someone to it, write to admin@jesusjourney.life.");
  const cents = trainingPrice(TRAINING_FEES[m.region], people) * 100;
  for (const t of rows.filter((x) => !x.paid_at && x.people === people && x.amount_cents === cents && x.checkout_session_id)) {
    const s = await retrieveCheckoutSession(t.checkout_session_id!);
    if (s.status === "complete") throw new MovementError(409, "Your payment is still being processed. Please check again in a few minutes.");
    if (s.status === "open" && s.url) return s.url;
  }
  const id = randomUUID();
  const session = await createCheckoutSession({
    amountCents: cents, currency: m.currency, productName: "Jesus Journey facilitator training", productDescription: `${m.name}, ${people} ${people === 1 ? "person" : "people"}`,
    successUrl: `${origin}/#/movement?checkout=training`, cancelUrl: `${origin}/#/movement?checkout=cancelled`, customerEmail: m.leader_email, metadata: { movementTrainingId: id },
  });
  await pool.query("INSERT INTO movement_trainings (id, movement_id, people, amount_cents, currency, checkout_session_id) VALUES ($1,$2,$3,$4,$5,$6)", [id, m.id, people, cents, m.currency, session.id]);
  return session.url ?? null;
}

/** Called from the Stripe webhook and again when the dashboard loads. Safe to repeat. */
export async function recordTrainingPayment(session: any): Promise<void> {
  if (session?.payment_status !== "paid") return;
  const [t] = await all<Training>("SELECT * FROM movement_trainings WHERE checkout_session_id = $1", [String(session.id)]);
  if (!t || t.paid_at) return;
  if (Number(session.amount_subtotal) !== t.amount_cents || String(session.currency).toLowerCase() !== t.currency) return console.error(`Training ${t.id}: paid session ${session.id} does not match its price`);
  if (!(await pool.query("UPDATE movement_trainings SET paid_at = now() WHERE id = $1 AND paid_at IS NULL", [t.id])).rowCount) return;
  const m = (await getMovement(t.movement_id))!;
  void tellGary(`training:${t.id}`, `Facilitator training paid: ${m.name}`, `${m.leader_name} (${m.leader_email}) paid for ${t.people} ${t.people === 1 ? "person" : "people"}. Please arrange the three-hour session. After it, record the date and add each facilitator in Movements.`, { label: "Open Movements", href: `${appBaseUrl()}/#/admin/movements` });
}
async function refreshTraining(movementId: string) {
  for (const t of await all<Training>("SELECT * FROM movement_trainings WHERE movement_id = $1 AND paid_at IS NULL AND created_at > now() - interval '3 days'", [movementId])) {
    try { await recordTrainingPayment(await retrieveCheckoutSession(t.checkout_session_id!)); } catch (err: any) { console.error("[training-payment-check]", t.id, err?.message ?? err); }
  }
}

export async function trainingView(m: Movement, checkPayments = false): Promise<TrainingView> {
  if (checkPayments) await refreshTraining(m.id);
  const [sessions, facilitators, credits] = await Promise.all([
    all<Training>("SELECT * FROM movement_trainings WHERE movement_id = $1 AND paid_at IS NOT NULL ORDER BY paid_at", [m.id]),
    all<{ id: string; name: string }>("SELECT a.id, a.name FROM movement_facilitators f JOIN admin_users a ON a.id = f.admin_id WHERE f.movement_id = $1 ORDER BY a.name", [m.id]),
    creditsFor(m.id),
  ]);
  return { fees: TRAINING_FEES[m.region], facilitators, credits, sessions: sessions.map((t) => ({ id: t.id, people: t.people, paidAt: t.paid_at!.toISOString(), heldOn: t.held_on })) };
}

export async function setTrainingHeld(m: Movement, trainingId: string, day: string | null) {
  if (day && day > localToday()) throw new MovementError(400, "Record the session after it has been held.");
  const done = await pool.query("UPDATE movement_trainings SET held_on = $3 WHERE id = $1 AND movement_id = $2 AND paid_at IS NOT NULL", [trainingId, m.id, day]);
  if (!done.rowCount) throw new MovementError(404, "That training session was not found.");
}
/** Gary adds a person only after their training and signed confidentiality agreement. */
export async function addMovementFacilitator(m: Movement, adminId: string): Promise<string> {
  const [person] = await all<{ name: string; role: string }>("SELECT name, role FROM admin_users WHERE id = $1 AND disabled_at IS NULL", [adminId]);
  if (!person || person.role === "owner") throw new MovementError(400, "Choose someone who has a facilitator sign-in.");
  await pool.query("INSERT INTO movement_facilitators (admin_id, movement_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [adminId, m.id]);
  return person.name;
}
/** Past credits are kept. Churches stay assigned until Gary changes them. */
export const removeMovementFacilitator = async (m: Movement, adminId: string) => { await pool.query("DELETE FROM movement_facilitators WHERE admin_id = $1 AND movement_id = $2", [adminId, m.id]); };
