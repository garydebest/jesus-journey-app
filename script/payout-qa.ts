// Facilitator payouts and training, end to end. Local jj_preview database ONLY; Stripe and Wise are
// local stubs, and the Wise stub fails the run if anything asks it to release money.
//   MAILER_TEST_OUTBOX=1 ADMIN_KEY=qa-admin-key ADMIN_USERNAME=admin DATABASE_URL=postgres://jj:jj@localhost:5432/jj_preview npx tsx script/payout-qa.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";
import WebSocket from "ws";

const url = new URL(process.env.DATABASE_URL!);
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/jj_preview", "QA is restricted to the local jj_preview database");
assert.equal(process.env.MAILER_TEST_OUTBOX, "1", "Set MAILER_TEST_OUTBOX=1");
if (!globalThis.WebSocket) (globalThis as any).WebSocket = WebSocket;
let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => { await fn(); passed++; console.log("  ✓", name); };

// ---- Stubs ----
const sessions = new Map<string, any>(), batches = new Map<string, any>(), transfers = new Map<string, any>(), quotes: any[] = [], fundingCalls: string[] = [];
let refuse = "", dropAfterCreate = false;
const recipients = [{ id: 501, currency: "CAD", name: { fullName: "Fay CAD" } }, { id: 502, currency: "GBP", name: { fullName: "Northern GBP" } }, { id: 503, currency: "USD", name: { fullName: "Uma USD" } }];
const stub = createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
  const raw = Buffer.concat(chunks).toString(), path = req.url!.split("?")[0];
  const json = (v: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
  if (/payments?$|fund/i.test(path)) { fundingCalls.push(path); return json({ message: "never" }, 500); }
  if (path.startsWith("/v1/checkout/sessions")) {
    if (req.method === "GET") return json(sessions.get(path.split("/").pop()!) ?? {});
    const f = new URLSearchParams(raw), s = { id: `cs_pay_${randomUUID()}`, url: "https://checkout.stripe.test/t", status: "open", payment_status: "unpaid", amount_subtotal: Number(f.get("line_items[0][price_data][unit_amount]")), currency: f.get("line_items[0][price_data][currency]"), metadata: { movementTrainingId: f.get("metadata[movementTrainingId]") } };
    sessions.set(s.id, s); return json(s);
  }
  assert.equal(req.headers.authorization, "Bearer wise-test");
  const body = raw ? JSON.parse(raw) : null;
  if (path === "/profiles") return json([{ id: 7, type: "PERSONAL" }, { id: 9, type: "BUSINESS" }]);
  if (path === "/accounts") return json({ content: recipients });
  if (path === "/profiles/9/quotes") { quotes.push(body); return json({ id: `q${quotes.length}` }); }
  if (path === "/profiles/9/batch-groups") { const b = { id: `b${batches.size + 1}`, status: "NEW", version: 0, transferIds: [] as string[] }; batches.set(b.id, b); return json(b); }
  const add = /^\/profiles\/9\/batch-groups\/(b\d+)\/transfers$/.exec(path);
  if (add) {
    if (String(body.targetAccount) === refuse) return json({ errors: [{ message: "Recipient is inactive" }] }, 422);
    const same = Array.from(transfers.values()).find((t) => t.customerTransactionId === body.customerTransactionId);
    const t = same ?? { id: 9000 + transfers.size, ...body, status: "incoming_payment_waiting", sourceCurrency: "CAD", sourceValue: 612.34 };
    if (!same) { transfers.set(String(t.id), t); batches.get(add[1]).transferIds.push(String(t.id)); }
    if (dropAfterCreate) { dropAfterCreate = false; return json({ message: "gateway" }, 502); }
    return json(t);
  }
  const batch = /^\/profiles\/9\/batch-groups\/(b\d+)$/.exec(path);
  if (batch) { const b = batches.get(batch[1]); if (req.method === "PATCH") { assert.equal(body.version, b.version); b.status = body.status; } return json(b); }
  const t = transfers.get(path.split("/").pop()!);
  return t ? json(t) : json({ message: "not found" }, 404);
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${(stub.address() as any).port}`;
Object.assign(process.env, { CUSTOM_CRED_API_STRIPE_COM_URL: stubUrl, CUSTOM_CRED_API_STRIPE_COM_TOKEN: "sk_test_stub", WISE_API_URL: stubUrl, APP_BASE_URL: "https://app.example.test", INTERNAL_CRON_SECRET: "cron" });
delete process.env.WISE_API_TOKEN;

const { ensureBootstrapped, pool, db } = await import("../server/storage") as any;
const { registerRoutes } = await import("../server/routes");
const { testOutbox } = await import("../server/mailer");
const { runPayoutSweep, settleReferral } = await import("../server/payouts");
const { churches, surveyWaves } = await import("../shared/schema");
const { gstOn, normalizeGst, previousMonth, referralFee, trainingPrice } = await import("../shared/payouts");
const { TRAINING_FEES } = await import("../server/pricing");
await ensureBootstrapped();
const q = (t: string, v: unknown[] = []) => pool.query(t, v).then((r: any) => r.rows);
await q("TRUNCATE payout_items, payout_invoices, payout_batches, payout_payees, payout_emails CASCADE");
const app = express(); app.use(express.json());
const server = createServer(app); await registerRoutes(server, app);
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await fetch(base + path, { method, headers: { "CF-IPCountry": "CA", "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json: any = {}; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
};
const ok = async (...a: Parameters<typeof call>) => { const r = await call(...a); assert.equal(r.status, 200, `${a[0]} ${a[1]}: ${r.text}`); return r.json; };
const settle = () => new Promise((r) => setTimeout(r, 300));
const tag = randomUUID().slice(0, 6), admin = (await call("POST", "/api/admin/login", { username: process.env.ADMIN_USERNAME || "admin", password: process.env.ADMIN_KEY })).json.token as string;
assert.ok(admin);
const person = async (name: string, role = "admin") => { const id = randomUUID(); await q("INSERT INTO admin_users (id, name, email, password_hash, role) VALUES ($1,$2,$3,'x',$4)", [id, name, `${name.split(" ")[0].toLowerCase()}-${tag}@example.test`, role]); return id; };
const fay = await person("Fay Facilitator"), mo = await person("Mo Movement"), owner = await person("Olive Owner", "owner"), uma = await person("Uma Abroad");
let n = 0;
const church = async (assigned: string | null) => {
  const id = `pay-${tag}-${++n}`;
  await db.insert(churches).values({ id, name: `Church ${n}`, primaryContactName: "Pat", primaryContactEmail: `${id}@example.test`, communityCode: id, passwordHash: "x", assignedAdminId: assigned });
  await db.insert(surveyWaves).values({ id: `w-${id}`, churchId: id, label: "QA", status: "not_started", paymentStatus: "paid", joinCode: `J-${id}`, minSampleSize: 40, priceCents: 49900, currency: "cad" });
  return { id, wave: `w-${id}` };
};
const journey = (wave: string, body: object) => call("PATCH", `/api/admin/waves/${wave}/journey`, body, admin);
const serve = async (c: { wave: string }) => { assert.equal((await journey(c.wave, { orientationCompleted: true })).status, 200); await q("UPDATE survey_waves SET status = 'closed' WHERE id = $1", [c.wave]); assert.equal((await journey(c.wave, { debriefCompleted: true })).status, 200); };
const item = async (c: { wave: string }) => (await q("SELECT * FROM payout_items WHERE wave_id = $1", [c.wave]))[0];
const backdate = () => q("UPDATE payout_items SET earned_at = '2027-01-31T20:00:00Z' WHERE invoice_id IS NULL");
const run = async (day: string, now = false) => { const r = await runPayoutSweep(now, day); assert.deepEqual(r.errors, []); return r; };
const linkFor = (to: string) => decodeURIComponent(/payout\/([\w.-]+)/.exec(JSON.stringify(testOutbox.filter((m: any) => m.to === to).at(-1)))![1]);
const mail = (name: string) => `${name}-${tag}@example.test`;

await test("prices, GST and months follow the approved rules", () => {
  assert.deepEqual([1, 2, 3, 5].map((p) => trainingPrice(TRAINING_FEES.canada, p)), [750, 750, 1000, 1500]);
  assert.deepEqual([TRAINING_FEES.uk, TRAINING_FEES.europe], [{ base: 375, extra: 125, credit: 100 }, { base: 450, extra: 150, credit: 120 }]);
  assert.equal(gstOn(30000), 1500); assert.equal(normalizeGst("12345 6789 rt-0001"), "123456789RT0001"); assert.equal(normalizeGst("123"), null); assert.equal(previousMonth("2027-01-01"), "2026-12");
});

let leader = "", movement: any;
const leaderEmail = `lead-${tag}@example.test`;
await test("training needs a paid setup, costs what the page says and opens one checkout", async () => {
  const r = await call("POST", "/api/movement/signup", { name: `Northern ${tag}`, country: "GB", leaderName: "Lee Leader", leaderEmail, password: "qa-password-1", expectedChurches: 5, startsOn: (await import("../server/storage")).localToday() });
  assert.equal(r.status, 201, r.text); leader = r.json.token; movement = r.json.movement;
  assert.equal((await call("POST", "/api/movement/training", { people: 3 }, leader)).status, 409);
  await ok("POST", `/api/admin/movements/cycles/${movement.cycles[0].id}/setup-paid`, {}, admin);
  for (const people of [0, 13, 1.5]) assert.equal((await call("POST", "/api/movement/training", { people }, leader)).status, 400);
  await ok("POST", "/api/movement/training", { people: 3 }, leader); await ok("POST", "/api/movement/training", { people: 3 }, leader);
  assert.equal(sessions.size, 1); const s = Array.from(sessions.values())[0]; assert.deepEqual([s.amount_subtotal, s.currency], [50000, "gbp"]);
  assert.equal((await call("POST", "/api/movement/training", { people: 3 })).status, 401);
});
await test("a paid session is recorded once, and another waits until it is held", async () => {
  const s = Array.from(sessions.values())[0]; s.payment_status = "paid"; s.status = "complete"; testOutbox.length = 0;
  let t = (await ok("GET", "/api/movement/me", undefined, leader)).training; assert.equal(t.sessions.length, 1); await ok("GET", "/api/movement/me", undefined, leader); await settle();
  assert.equal(testOutbox.filter((m: any) => /training paid/i.test(m.subject)).length, 1);
  assert.equal((await call("POST", "/api/movement/training", { people: 1 }, leader)).status, 409);
  const path = `/api/admin/movements/${movement.id}/trainings/${t.sessions[0].id}`;
  assert.equal((await call("PATCH", path, { heldOn: "2099-01-01" }, admin)).status, 400); await ok("PATCH", path, { heldOn: "2026-12-01" }, admin);
  await ok("POST", "/api/movement/training", { people: 1 }, leader);
  assert.equal((await call("POST", `/api/admin/movements/${movement.id}/facilitators`, { adminId: owner }, admin)).status, 400);
  await ok("POST", `/api/admin/movements/${movement.id}/facilitators`, { adminId: mo }, admin);
  assert.deepEqual((await ok("GET", "/api/movement/me", undefined, leader)).training.facilitators.map((f: any) => f.name), ["Mo Movement"]);
});

const a = await church(fay), b = await church(mo), c = await church(null), d = await church(owner), e = await church(fay), f = await church(mo);
await test("each completed debrief records the right payee once", async () => {
  await q("INSERT INTO movement_churches (church_id, movement_id, status) VALUES ($1,$2,'connected')", [b.id, movement.id]);
  for (const x of [a, b, c, d]) await serve(x);
  await journey(a.wave, { debriefCompleted: true });
  assert.deepEqual([(await item(a)).amount_cents, (await item(a)).currency, (await item(a)).held_reason], [30000, "cad", null]);
  assert.deepEqual([(await item(b)).amount_cents, (await item(b)).currency, (await item(b)).held_reason], [10000, "gbp", null]);
  assert.equal(await item(c), undefined); assert.equal(await item(d), undefined);
});
await test("a change of facilitator, or a church outside the movement, waits for the owner", async () => {
  await journey(e.wave, { orientationCompleted: true }); await q("UPDATE churches SET assigned_admin_id = $2 WHERE id = $1", [e.id, uma]);
  await q("UPDATE survey_waves SET status = 'closed' WHERE id = $1", [e.wave]); await journey(e.wave, { debriefCompleted: true }); await serve(f);
  assert.match((await item(e)).held_reason, /Someone else/); assert.match((await item(f)).held_reason, /not connected/);
  await backdate(); await run("2027-02-01"); assert.equal((await item(e)).invoice_id, null);
  await ok("POST", `/api/admin/payouts/items/${f.wave}/remove`, {}, admin); await ok("POST", `/api/admin/payouts/items/${e.wave}/approve`, {}, admin);
  assert.equal((await call("POST", `/api/admin/payouts/items/${e.wave}/approve`, {}, admin)).status, 409);
});
await test("a campus debrief pays $200 when a facilitator leads it, and can be undone", async () => {
  const site = async (c: { id: string; wave: string }) => { const id = randomUUID(); await q("INSERT INTO campuses (id, church_id, name) VALUES ($1,$2,'North')", [id, c.id]);
    await q("INSERT INTO wave_campuses (id, wave_id, campus_id, name, join_code, adults, fee_cents, debrief_fee_cents, position, report_status) VALUES ($1,$2,$1,'North',$3,50,20000,20000,0,'reported')", [id, c.wave, `C-${id}`]); return id; };
  const mark = (c: { wave: string }, id: string, body: object) => ok("PATCH", `/api/admin/waves/${c.wave}/campuses/${id}/debrief`, body, admin), saved = (id: string) => item({ wave: `campus:${id}` });
  const north = await site(a), given = await site(b);
  await mark(a, north, { completed: true, ledByOwner: true }); assert.equal(await saved(north), undefined, "nothing is owed when Gary leads it");
  await mark(a, north, { completed: false }); await mark(a, north, { completed: true }); await mark(a, north, { completed: true });
  const row = await saved(north); assert.deepEqual([row.amount_cents, row.currency, row.held_reason, row.church_name], [20000, "cad", null, "Church 1, North campus debrief"]);
  assert.equal((await item(a)).amount_cents, 30000, "the main debrief is separate");
  await mark(a, north, { completed: false }); assert.equal(await saved(north), undefined);
  await mark(b, given, { completed: true }); assert.match((await saved(given)).held_reason, /no movement credit/);
  await ok("POST", `/api/admin/payouts/items/${encodeURIComponent(`campus:${given}`)}/remove`, {}, admin); await mark(b, given, { completed: false });
});
let fayLink = "", moLink = "";
await test("one draft for each payee, emailed once, with links that cannot be guessed", async () => {
  assert.equal((await q("SELECT 1 FROM payout_invoices")).length, 2);
  await run("2027-02-01"); await run("2027-02-02");
  assert.equal((await q("SELECT 1 FROM payout_invoices")).length, 3);
  for (const to of [mail("fay"), leaderEmail, mail("uma")]) assert.equal(testOutbox.filter((m: any) => m.to === to && /confirm your/.test(m.subject)).length, 1, to);
  fayLink = linkFor(mail("fay")); moLink = linkFor(leaderEmail);
  const v = await ok("POST", "/api/payout-invoice", { token: fayLink }); assert.deepEqual([v.status, v.totalCents, v.items.length, v.items[0].date], ["draft", 30000, 1, "2027-01-31"]);
  for (const token of ["", "x", fayLink.split(".")[0], fayLink.slice(0, -2) + "zz", `${moLink.split(".")[0]}.${fayLink.split(".")[1]}`]) assert.equal((await call("POST", "/api/payout-invoice", { token })).status, 404);
});
await test("a debrief can be undone until the invoice is confirmed", async () => {
  assert.equal((await journey(a.wave, { debriefCompleted: false })).status, 200); assert.equal(await item(a), undefined);
  assert.equal((await call("POST", "/api/payout-invoice", { token: fayLink })).status, 404);
  await journey(a.wave, { debriefCompleted: true }); await backdate(); await run("2027-02-02"); 
  fayLink = linkFor(mail("fay"));
  assert.equal((await call("POST", "/api/payout-invoice/confirm", { token: fayLink, gstNumber: "", subtotalCents: 1 })).status, 409);
  assert.equal((await call("POST", "/api/payout-invoice/confirm", { token: fayLink, gstNumber: "12", subtotalCents: 30000 })).status, 400);
  testOutbox.length = 0;
  const v = await ok("POST", "/api/payout-invoice/confirm", { token: fayLink, gstNumber: "123456789 RT0001", subtotalCents: 30000 });
  assert.deepEqual([v.status, v.gstCents, v.totalCents], ["confirmed", 1500, 31500]);
  await ok("POST", "/api/payout-invoice/confirm", { token: fayLink, gstNumber: "", subtotalCents: 30000 }); await settle();
  assert.equal(testOutbox.filter((m: any) => /confirmed an invoice/.test(m.subject)).length, 1);
  assert.equal((await ok("POST", "/api/payout-invoice", { token: fayLink })).gstCents, 1500);
  assert.equal((await journey(a.wave, { debriefCompleted: false })).status, 409);
});
const invoiceOf = async (link: string) => (await q("SELECT * FROM payout_invoices WHERE id = $1", [link.split(".")[0]]))[0];
await test("a batch waits for open drafts, then goes ahead on the 7th without missing payees", async () => {
  process.env.WISE_API_TOKEN = "wise-test";
  const payees = (await ok("GET", "/api/admin/payouts", undefined, admin)).payees, id = (name: string) => payees.find((p: any) => p.name.startsWith(name)).id;
  assert.equal((await call("PATCH", `/api/admin/payouts/payees/${id("Northern")}`, { recipientId: "501" }, admin)).status, 400);
  for (const [name, r] of [["Fay", "501"], ["Northern", "502"], ["Uma", "503"]]) await ok("PATCH", `/api/admin/payouts/payees/${id(name)}`, { recipientId: r }, admin);
  assert.equal((await run("2027-02-06")).drafted, 0); assert.equal(batches.size, 0);
  await ok("POST", "/api/payout-invoice/confirm", { token: moLink, gstNumber: "", subtotalCents: 10000 });
  // Wise makes the transfer but the answer is lost: the next run must not make a second one.
  dropAfterCreate = true; testOutbox.length = 0;
  assert.equal((await runPayoutSweep(false, "2027-02-07")).errors.length, 1);
  assert.equal((await run("2027-02-08")).drafted, 2);
  assert.equal(batches.size, 1); assert.equal(transfers.size, 2); assert.equal(batches.get("b1").status, "COMPLETED");
  assert.deepEqual(quotes.filter((x) => x.targetAccount === 502)[0], { sourceCurrency: "CAD", targetCurrency: "GBP", targetAmount: 100, targetAccount: 502 });
  assert.equal(testOutbox.filter((m: any) => /ready for you to approve/.test(m.subject)).length, 1);
  assert.equal((await call("POST", `/api/admin/payouts/invoices/${(await invoiceOf(fayLink)).id}/paid`, {}, admin)).status, 409);
});
await test("payment is recorded only when Wise has sent it, and a cancelled one comes back", async () => {
  await run("2027-02-09"); assert.equal((await invoiceOf(fayLink)).status, "batched");
  transfers.get((await invoiceOf(moLink)).wise_transfer_id).status = "outgoing_payment_sent"; transfers.get((await invoiceOf(fayLink)).wise_transfer_id).status = "cancelled";
  refuse = "501"; testOutbox.length = 0; await run("2027-02-09");
  const m = await invoiceOf(moLink), y = await invoiceOf(fayLink);
  assert.deepEqual([m.status, m.paid_cad_cents, m.paid_method], ["paid", 61234, "wise"]); assert.equal(y.status, "confirmed"); assert.equal(y.wise_transfer_id, null);
  assert.equal(testOutbox.filter((x: any) => x.to === leaderEmail && /has been sent/.test(x.subject)).length, 1);
  assert.ok(testOutbox.some((x: any) => /did not go through/.test(x.subject)) && testOutbox.some((x: any) => /refused/.test(x.subject)));
  refuse = ""; const before = transfers.size; assert.equal((await run("2027-02-10")).drafted, 1); assert.equal(transfers.size, before + 1);
  transfers.get((await invoiceOf(fayLink)).wise_transfer_id).status = "outgoing_payment_sent"; await run("2027-02-11"); assert.equal((await invoiceOf(fayLink)).paid_cad_cents, 31500);
  assert.equal((await ok("GET", "/api/movement/me", undefined, leader)).training.credits[0].status, "paid");
});
await test("a Canadian-dollar fee to a foreign account is converted, and a manual payment is recorded", async () => {
  const link = (await q("SELECT i.id FROM payout_invoices i JOIN payout_payees p ON p.id = i.payee_id WHERE p.ref_id = $1", [uma]))[0].id;
  testOutbox.length = 0; await q("UPDATE payout_invoices SET created_at = now() - interval '4 days' WHERE id = $1", [link]); await run("2027-02-11"); await run("2027-02-11");
  assert.equal(testOutbox.filter((m: any) => m.to === mail("uma") && /^Reminder/.test(m.subject)).length, 1);
  await ok("POST", "/api/payout-invoice/confirm", { token: linkFor(mail("uma")), gstNumber: "", subtotalCents: 30000 });
  await q("UPDATE payout_payees SET wise_recipient_id = NULL WHERE ref_id = $1", [uma]); assert.equal((await run("2027-02-12", true)).drafted, 0);
  await ok("POST", `/api/admin/payouts/invoices/${link}/paid`, {}, admin); assert.equal((await call("POST", `/api/admin/payouts/invoices/${link}/paid`, {}, admin)).status, 409);
  const { totals } = await ok("GET", "/api/admin/payouts", undefined, admin);
  assert.deepEqual(totals.map((t: any) => t.cadCents).sort((x: number, y: number) => x - y), [30000, 31500, 61234]);
  const { addTransfer } = await import("../server/wise"); batches.set("b99", { id: "b99", transferIds: [] });
  await addTransfer("b99", { recipientId: "503", recipientCurrency: "USD", currency: "cad", cents: 30000, reference: "x", transactionId: randomUUID() });
  assert.deepEqual(quotes.at(-1), { sourceCurrency: "CAD", targetCurrency: "USD", sourceAmount: 300, targetAccount: 503 });
});
await test("a referral is recorded once, acknowledged in writing and owed when the church first pays", async () => {
  const put = (id: string, adminId: string | null) => call("PUT", `/api/admin/referrals/${id}`, { adminId }, admin), fee = (id: string) => item({ wave: `referral:${id}` });
  const prospect = async (adults: number) => { const x = await church(null); await q("UPDATE survey_waves SET payment_status = 'unpaid', min_sample_size = $2, currency = 'usd' WHERE id = $1", [x.wave, adults]); return x; };
  const pay = async (x: { id: string; wave: string }, when = new Date(), status = "paid") => { await q("UPDATE survey_waves SET payment_status = $3, paid_at = $2 WHERE id = $1", [x.wave, when.toISOString(), status]); await settleReferral(x.id); };
  const view = async (id: string) => (await ok("GET", "/api/admin/referrals", undefined, admin)).referrals.find((r: any) => r.churchId === id);
  assert.deepEqual([200, 201, 400, 401, 700, 701, 1200, 1201, 1500, 1501].map(referralFee), [5000, 10000, 10000, 20000, 20000, 30000, 30000, 40000, 40000, 50000]);
  assert.ok(!(await ok("GET", "/api/admin/referrals", undefined, admin)).people.some((p: any) => p.id === owner));
  const g = await prospect(450); assert.equal((await put(g.id, owner)).status, 400); testOutbox.length = 0;
  assert.equal((await put(g.id, uma)).status, 200); assert.equal((await put(g.id, uma)).status, 200);
  assert.equal(testOutbox.filter((m: any) => m.to === mail("uma") && /referral/.test(m.subject)).length, 1); assert.match(testOutbox[0].text as string, /401 to 700 adults: CAD 200\.00/);
  await settleReferral(g.id); assert.equal(await fee(g.id), undefined, "nothing is owed before the church pays"); assert.equal((await view(g.id)).state, "waiting");
  await pay(g); await pay(g); const row = await fee(g.id); assert.deepEqual([row.amount_cents, row.currency, row.held_reason, row.admin_id], [20000, "cad", null, uma]); assert.equal((await view(g.id)).state, "owed");
  const owed = (await ok("GET", "/api/admin/payouts", undefined, admin)).owed.filter((o: any) => o.payee === "Uma Abroad" && o.currency === "cad"); assert.equal(owed.reduce((n: number, o: any) => n + o.referralCents, 0), 20000);
  await q("INSERT INTO survey_waves (id, church_id, label, status, payment_status, join_code, min_sample_size, paid_at) VALUES ($1,$2,'Again','not_started','paid',$1,900,$3)", [`again-${g.id}`, g.id, new Date().toISOString()]); await settleReferral(g.id);
  assert.deepEqual((await q("SELECT amount_cents FROM payout_items WHERE wave_id = ANY($1)", [[`referral:${g.id}`, `again-${g.id}`]])).map((x: any) => x.amount_cents), [20000], "a repeat survey earns nothing"); await q("DELETE FROM survey_waves WHERE id = $1", [`again-${g.id}`]);
  await pay(g, new Date(), "refunded"); assert.equal(await fee(g.id), undefined, "a full refund takes the fee back"); await pay(g);
  assert.equal((await put(g.id, null)).status, 200); assert.equal(await fee(g.id), undefined); assert.equal(await view(g.id), undefined);
  const late = await prospect(100); await put(late.id, uma); await pay(late, new Date(Date.now() + 95 * 86_400_000)); assert.match((await fee(late.id)).held_reason, /more than 90 days/);
  const after = await prospect(100); await pay(after, new Date(Date.now() - 86_400_000)); await put(after.id, uma); assert.match((await fee(after.id)).held_reason, /after the church paid/); assert.equal((await view(after.id)).state, "held");
  const given = await prospect(100); await put(given.id, mo); await pay(given); assert.match((await fee(given.id)).held_reason, /movement provided/);
  const free = await prospect(100); await put(free.id, uma); await q("UPDATE survey_waves SET payment_method = 'complimentary' WHERE id = $1", [free.wave]); await pay(free); assert.equal(await fee(free.id), undefined);
  for (const x of [late, after, given, free]) assert.equal((await put(x.id, null)).status, 200);
  // On an invoice, and fixed once that invoice is confirmed.
  await put(g.id, fay); await q("UPDATE payout_referrals SET recorded_at = '2027-02-01T20:00:00Z' WHERE church_id = $1", [g.id]); await q("DELETE FROM payout_items WHERE wave_id = $1", [`referral:${g.id}`]); await pay(g, new Date("2027-02-15T20:00:00Z")); testOutbox.length = 0;
  await run("2027-03-01"); const link = linkFor(mail("fay")), v = await ok("POST", "/api/payout-invoice", { token: link }); assert.deepEqual([v.totalCents, v.items[0].referral, v.items[0].date], [20000, true, "2027-02-15"]);
  await ok("POST", "/api/payout-invoice/confirm", { token: link, gstNumber: "", subtotalCents: 20000 }); const no = await put(g.id, null); assert.equal(no.status, 409); assert.match(no.json.message, /referral fee/); assert.equal((await view(g.id)).state, "invoiced");
});
await test("payouts are owner-only, and nothing ever asked Wise to release money", async () => {
  const { createAdminSession } = await import("../server/auth") as any, fac = createAdminSession({ id: fay, sessionVersion: 0 });
  for (const t of [undefined, leader]) assert.equal((await call("GET", "/api/admin/payouts", undefined, t)).status, 401);
  assert.equal((await call("GET", "/api/admin/payouts", undefined, fac)).status, 403); assert.equal((await call("POST", "/api/admin/payouts/run", {}, fac)).status, 403);
  assert.equal((await call("GET", "/api/admin/referrals", undefined, fac)).status, 403); assert.equal((await call("PUT", `/api/admin/referrals/${a.id}`, { adminId: fay }, fac)).status, 403);
  const sweep = await (await fetch(base + "/api/internal/run-reminder-sweep", { method: "POST", headers: { "x-cron-secret": "cron" } })).json() as any; assert.deepEqual(sweep.facilitatorPayouts.errors, []);
  assert.deepEqual(fundingCalls, []);
});
await q("DELETE FROM movements WHERE leader_email = $1", [leaderEmail]);
await q("TRUNCATE payout_items, payout_invoices, payout_batches, payout_payees, payout_emails CASCADE"); await q("DELETE FROM admin_users WHERE id = ANY($1)", [[fay, mo, owner, uma]]);
console.log(`\npayout-qa: ${passed} checks passed`);
process.exit(0);
