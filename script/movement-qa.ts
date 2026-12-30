// Movements, end to end: setup payment, codes, connecting churches, the running
// total, cycle ends, balances, refunds and what each person can see. Local jj_preview database ONLY; Stripe and report
// storage are local stubs and mail is captured in memory.
//   MAILER_TEST_OUTBOX=1 ADMIN_KEY=qa-admin-key ADMIN_USERNAME=admin DATABASE_URL=postgres://jj:jj@localhost:5432/jj_preview npx tsx script/movement-qa.ts
import assert from "node:assert/strict";
import express from "express";
import { createServer, type IncomingMessage } from "node:http";
import WebSocket from "ws";
import { ITEM_CODES } from "../shared/schema";
import { addMonths, cycleEnd, movementBalance } from "../shared/movements";

const url = new URL(process.env.DATABASE_URL!);
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/jj_preview", "QA is restricted to the local jj_preview database");
assert.equal(process.env.MAILER_TEST_OUTBOX, "1", "Set MAILER_TEST_OUTBOX=1");
if (!globalThis.WebSocket) (globalThis as any).WebSocket = WebSocket;

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => { await fn(); passed++; console.log("  ✓", name); };

// ---- Stubs --------------------------------------------------------------------
const sessions = new Map<string, any>(), refunds: any[] = [], objects = new Map<string, Buffer>();
let failRefund = true, failStorage = false;
const invoices = new Map<string, any>(), rawTotals: string[] = [];
const read = async (req: IncomingMessage) => { const c: Buffer[] = []; for await (const x of req) c.push(Buffer.from(x)); return Buffer.concat(c); };
const stub = createServer(async (req, res) => {
  const body = await read(req), path = req.url!;
  const json = (v: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
  const key = path.split("/church-reports/")[1]?.split("?")[0];
  if (key) {
    if (req.method !== "GET" && failStorage) return json({ message: "synthetic storage failure" }, 500);
    if (req.method !== "GET") { objects.set(key, body); return json({ Key: `church-reports/${key}` }); }
    res.writeHead(objects.has(key) ? 200 : 404, { "Content-Type": "application/pdf" }); return res.end(objects.get(key));
  }
  const form = new URLSearchParams(body.toString());
  if (req.method === "POST" && path === "/v1/checkout/sessions") {
    let subtotal = 0; const items: string[] = [];
    for (let i = 0; form.has(`line_items[${i}][quantity]`); i++) {
      const n = Number(form.get(`line_items[${i}][quantity]`)), each = Number(form.get(`line_items[${i}][price_data][unit_amount]`));
      subtotal += n * each; items.push(`${n}x${each}`);
    }
    const s = { id: `cs_mv_${Date.now()}_${sessions.size}`, url: "https://checkout.stripe.test/x", status: "open", payment_status: "unpaid", amount_subtotal: subtotal, amount_total: Math.round(subtotal * 1.05), currency: form.get("line_items[0][price_data][currency]"), automatic_tax: { enabled: true }, payment_intent: null as string | null, customer: form.get("customer_creation") === "always" ? "cus_mv" : null, metadata: { movementCycleId: form.get("metadata[movementCycleId]") }, items };
    sessions.set(s.id, s); return json(s);
  }
  if (req.method === "POST" && path === "/v1/refunds") {
    if (failRefund) return json({ error: { message: "synthetic refusal" } }, 402);
    refunds.push({ ...Object.fromEntries(form), key: req.headers["idempotency-key"] }); return json({ id: `re_${refunds.length}` });
  }
  if (req.method === "POST" && path === "/v1/invoices") {
    const i = { id: `in_${invoices.size + 1}`, status: "draft", subtotal: 0, currency: form.get("currency"), customer: form.get("customer"), tax: form.get("automatic_tax[enabled]"), lines: { data: [] as any[] }, hosted_invoice_url: null as string | null, sent: 0 };
    invoices.set(i.id, i); return json(i);
  }
  if (req.method === "POST" && path === "/v1/invoiceitems") { const i = invoices.get(form.get("invoice")!); i.subtotal += Number(form.get("amount")); i.lines.data.push(Object.fromEntries(form)); return json({ id: "ii" }); }
  const inv = /^\/v1\/invoices\/(in_\d+)(?:\/(\w+))?$/.exec(path);
  if (inv) {
    const i = invoices.get(inv[1]);
    if (inv[2] === "finalize") { i.status = "open"; i.hosted_invoice_url = `https://invoice.stripe.test/${i.id}`; }
    if (inv[2] === "send") i.sent++;
    if (inv[2] === "void") i.status = "void";
    return json(i);
  }
  const s = sessions.get(path.split("/").pop()!);
  return s ? json(s) : json({ error: { message: "not found" } }, 404);
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${(stub.address() as any).port}`;
Object.assign(process.env, { SUPABASE_URL: stubUrl, SUPABASE_SERVICE_ROLE_KEY: "synthetic-local-storage-emulator-only", CUSTOM_CRED_API_STRIPE_COM_URL: stubUrl, CUSTOM_CRED_API_STRIPE_COM_TOKEN: "sk_test_stub", APP_BASE_URL: "https://app.example.test", DEBRIEF_CALENDLY_URL: "https://calendly.example.test/debrief", INTERNAL_CRON_SECRET: "cron", STRIPE_WEBHOOK_SECRET: "whsec_qa" });

const { ensureBootstrapped, pool, storage } = await import("../server/storage");
const { registerRoutes } = await import("../server/routes");
const { saveChurchResponse } = await import("../server/closeSurvey");
const { testOutbox } = await import("../server/mailer");
await ensureBootstrapped();
const app = express();
app.use(express.json({ limit: "1mb", verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
const server = createServer(app);
await registerRoutes(server, app);
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await fetch(base + path, { method, headers: { "CF-IPCountry": "CA", ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: any = {}; try { json = JSON.parse(buf.toString()); } catch {}
  return { status: res.status, json, buf, text: buf.subarray(0, 300).toString() };
};
const settle = () => new Promise((r) => setTimeout(r, 500));
const stamp = Date.now();
const admin = (await call("POST", "/api/admin/login", { username: process.env.ADMIN_USERNAME || "admin", password: process.env.ADMIN_KEY })).json.token as string;
assert.ok(admin, "shared admin login");

await test("cycle dates and balances follow the approved rules", async () => {
  const { MOVEMENT_FEES } = await import("../server/pricing");
  assert.equal(cycleEnd("2027-01-15", 12), "2028-01-14"); assert.equal(addMonths("2027-08-31", 6), "2028-02-29"); assert.equal(cycleEnd("2028-02-29", 24), "2030-02-27");
  assert.deepEqual([3, 9, 10, 24, 25, 49, 50, 99, 100, 400].map((n) => movementBalance(MOVEMENT_FEES.canada, n)), [0, 0, 700, 700, 1700, 1700, 2700, 2700, 3700, 3700]);
  assert.deepEqual([MOVEMENT_FEES.uk.setup, ...MOVEMENT_FEES.uk.balances], [625, 350, 850, 1350, 1850]);
  assert.deepEqual([MOVEMENT_FEES.europe.setup, ...MOVEMENT_FEES.europe.balances], [750, 420, 1020, 1620, 2220]);
  assert.deepEqual((await call("GET", "/api/pricing")).json.movementFees, MOVEMENT_FEES.canada);
});
const { localToday } = await import("../server/storage");
const { addDays, churchOptions } = await import("../shared/movements");
const today = localToday(), q = (t: string, v: unknown[] = []) => pool.query(t, v).then((r) => r.rows);
const leaderEmail = (n: string) => `leader-${n}-${stamp}@example.test`;
const makeMovement = (n: string, extra = {}) => call("POST", "/api/movement/signup", { name: `Riverside ${n} ${stamp}`, country: "CA", leaderName: "Lee Leader", leaderEmail: leaderEmail(n), password: "qa-password-1", expectedChurches: 12, startsOn: today, ...extra });
const sweep = async () => (await fetch(base + "/api/internal/run-reminder-sweep", { method: "POST", headers: { "x-cron-secret": "cron" } })).json();
const payFor = async (token: string) => {
  const view = (await call("GET", "/api/movement/me", undefined, token)).json, cycle = view.cycles.find((c: any) => ["pending_payment", "pilot"].includes(c.status));
  const out = await call("POST", `/api/movement/cycles/${cycle.id}/checkout`, {}, token); assert.equal(out.status, 200, out.text);
  const s = Array.from(sessions.values()).pop(); s.payment_status = "paid"; s.status = "complete"; s.payment_intent = "pi_mv"; return s;
};
const me = async (token: string) => (await call("GET", "/api/movement/me", undefined, token)).json;
let leader = "", view: any, code = "";

await test("a movement signs up, and has no code until the setup fee is paid", async () => {
  assert.equal((await makeMovement("bad", { expectedChurches: 2 })).status, 400);
  assert.equal((await makeMovement("bad", { startsOn: addDays(today, -1) })).status, 400);
  const r = await makeMovement("a"); assert.equal(r.status, 201, r.text);
  leader = r.json.token; view = r.json.movement;
  assert.equal(view.code, null); assert.equal(view.cycles[0].status, "pending_payment");
  assert.equal((await makeMovement("a")).status, 409);
  assert.equal((await call("GET", "/api/movement/me")).status, 401);
  assert.equal((await call("POST", "/api/movement/login", { email: leaderEmail("a"), password: "wrong-password" })).status, 401);
  assert.equal((await call("POST", "/api/movement/login", { email: leaderEmail("a").toUpperCase(), password: "qa-password-1" })).status, 200);
});
await test("a payment for the wrong amount does not open a cycle, and an open checkout is reused", async () => {
  const s = await payFor(leader); s.amount_subtotal = 100;
  assert.equal((await me(leader)).cycles[0].status, "pending_payment");
  s.amount_subtotal = 125000; s.payment_status = "unpaid"; s.status = "open";
  const before = sessions.size; await call("POST", `/api/movement/cycles/${view.cycles[0].id}/checkout`, {}, leader); assert.equal(sessions.size, before);
  assert.deepEqual(s.items, ["1x125000"]);
});
await test("payment arrives by webhook and creates the code", async () => {
  testOutbox.length = 0;
  const s = Array.from(sessions.values()).pop(); s.payment_status = "paid"; s.status = "complete"; s.payment_intent = "pi_mv";
  const raw = JSON.stringify({ type: "checkout.session.completed", data: { object: s } }), t = Math.floor(Date.now() / 1000);
  const { createHmac } = await import("node:crypto");
  const sig = createHmac("sha256", "whsec_qa").update(`${t}.${raw}`).digest("hex");
  for (let i = 0; i < 2; i++) assert.equal((await fetch(base + "/api/stripe/webhook", { method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": `t=${t},v1=${sig}` }, body: raw })).status, 200);
  view = await me(leader); code = view.code; await settle();
  assert.match(code, /^MOVE-[2-9A-HJKMNP-Z]{6}$/); assert.equal(view.cycles[0].endsOn, cycleEnd(today, 12));
  assert.equal(testOutbox.filter((m) => m.to === leaderEmail("a")).length, 1); assert.ok(view.invitation.body.includes(code));
  assert.equal((await call("GET", `/api/join/${code}`)).json.message, "This is a movement code for church sign-up. Please ask your church for its survey code.");
});
await test("a reset link works once and signs other devices out", async () => {
  testOutbox.length = 0; await call("POST", "/api/movement/forgot-password", { email: leaderEmail("a") }); await settle();
  const token = /movement\/reset\/([\w-]+)/.exec(JSON.stringify(testOutbox))![1];
  assert.equal((await call("POST", "/api/movement/reset-password", { token, password: "short" })).status, 400);
  assert.equal((await call("POST", "/api/movement/reset-password", { token, password: "qa-password-9" })).status, 200);
  assert.equal((await call("POST", "/api/movement/reset-password", { token, password: "qa-password-9" })).status, 400);
  assert.equal((await call("GET", "/api/movement/me", undefined, leader)).status, 401);
  leader = (await call("POST", "/api/movement/login", { email: leaderEmail("a"), password: "qa-password-9" })).json.token;
});

let seq = 0;
const church = async (n: string, movementCode?: string) => {
  // Sign-up is limited per address, so each synthetic church comes from its own.
  const res = await fetch(base + "/api/churches/signup", { method: "POST", headers: { "Content-Type": "application/json", "CF-IPCountry": "CA", "true-client-ip": `10.0.0.${++seq}` }, body: JSON.stringify({ name: `${n} ${stamp}`, primaryContactName: "Pat Example", primaryContactEmail: `${n.toLowerCase()}-${stamp}@example.test`, region: "British Columbia", password: "qa-password-1", confirmDifferentChurch: true, movementCode }) });
  const json: any = await res.json(); return { status: res.status, token: json.token as string, id: json.church?.id as string, message: json.message };
};
const buy = async (c: { token: string }) => {
  const r = await call("POST", "/api/waves", { label: "Spring", minSampleSize: 40 }, c.token); assert.equal(r.status, 201, r.text);
  const s = Array.from(sessions.values()).pop(); s.payment_status = "paid"; s.payment_intent = "pi_ch";
  await call("GET", `/api/waves/${r.json.wave.id}/payment-status`, undefined, c.token); return r.json.wave.id as string;
};
const activate = async (c: { token: string }, waveId: string) => {
  await call("PATCH", `/api/admin/waves/${waveId}/journey`, { orientationCompleted: true }, admin);
  const plan0 = (await call("GET", "/api/churches/plan", undefined, c.token)).json;
  const r = await call("POST", `/api/waves/${waveId}/confirm-plan`, { ...(plan0.plan ?? {}), minSampleSize: 40, opensAt: "2026-12-01", closesAt: "2099-01-31" }, c.token); assert.equal(r.status, 200, r.text);
  return r.json.wave.joinCode as string;
};
const answers = async (waveId: string, n: number) => { for (let i = 0; i < n; i++) await saveChurchResponse(waveId, { ...Object.fromEntries(ITEM_CODES.map((k, j) => [k, 1 + (j * 7 + i) % 5])), journeyPre: 3, journeyPost: 3 + i % 2, spiritualChange: 1 + i % 3, gender: i % 2 ? "Male" : "Female", ageGroup: "30-39", commentText: i % 5 === 0 ? "SECRETPHRASE I have grown through my small group." : null } as any); };
const close = (c: { token: string }, waveId: string) => call("POST", `/api/waves/${waveId}/close`, {}, c.token);
type C = Awaited<ReturnType<typeof church>>;
let hope: C, grace: C, old: C, wrong: C, hopeWave = "", graceWave = "", oldWave = "";

await test("a church joins at sign-up with the code; a wrong code creates nothing", async () => {
  const bad = await church("Nope", "MOVE-222222"); assert.equal(bad.status, 400); assert.equal(await storage.getChurchByEmail(`nope-${stamp}@example.test`), undefined);
  testOutbox.length = 0; hope = await church("Hope", ` ${code.toLowerCase()} `); assert.equal(hope.status, 201, hope.message); grace = await church("Grace", code); await settle();
  assert.ok(testOutbox.some((m) => m.to === leaderEmail("a") && /Hope/.test(m.subject))); assert.ok(testOutbox.some((m) => /^\[Jesus Journey\] Hope/.test(m.subject)));
  assert.equal((await call("GET", "/api/churches/me/movement", undefined, hope.token)).json.movement.name, view.name);
});
await test("an existing church is connected only after its account holder confirms", async () => {
  old = await church("Old"); oldWave = await buy(old); testOutbox.length = 0;
  const add = (id: string) => call("POST", `/api/admin/movements/${view.id}/churches`, { churchId: id }, admin);
  assert.equal((await add(old.id)).status, 200); assert.equal((await call("POST", `/api/admin/movements/${view.id}/churches`, { churchId: old.id }, leader)).status, 401);
  const token = /church\/movement\/([\w-]+)/.exec(JSON.stringify(testOutbox))![1];
  assert.equal((await call("GET", "/api/churches/me/movement", undefined, old.token)).json.movement, null);
  assert.equal((await call("POST", "/api/movement-confirm/check", { token })).json.movementName, view.name);
  assert.equal((await me(leader)).churches.find((c: any) => c.churchId === old.id).status, "awaiting_confirmation");
  assert.equal((await call("POST", "/api/movement-confirm", { token })).status, 200); assert.equal((await call("POST", "/api/movement-confirm", { token })).status, 400);
  assert.equal((await add(old.id)).status, 409);
});
await test("the Movements page can list every church the owner may add", async () => {
  const options = churchOptions((await call("GET", "/api/admin/churches", undefined, admin)).json.churches);
  assert.ok(options.length > 1, "several churches are needed to test sorting"); assert.ok(options.every((o) => o.id && o.name));
  assert.deepEqual(options.map((o) => o.name), options.map((o) => o.name).sort((a, b) => a.localeCompare(b)));
});
await test("participants are told, and only for surveys activated after joining", async () => {
  const late = await church("Late"), lateWave = await buy(late), lateCode = await activate(late, lateWave);
  await call("POST", `/api/admin/movements/${view.id}/churches`, { churchId: late.id }, admin); await q("UPDATE movement_churches SET status = 'connected' WHERE church_id = $1", [late.id]);
  assert.equal((await call("GET", `/api/join/${lateCode}`)).json.movementName, undefined);
  await answers(lateWave, 32); assert.equal((await close(late, lateWave)).status, 200);
  assert.equal((await me(leader)).cycles[0].finished, 0, "an already open survey is not counted");
  hopeWave = await buy(hope); assert.equal((await call("GET", `/api/join/${await activate(hope, hopeWave)}`)).json.movementName, view.name);
  graceWave = await buy(grace); await activate(grace, graceWave); await activate(old, oldWave);
});
await test("a replaced code stops working, and a church can be removed before it closes", async () => {
  await call("POST", "/api/movement/code", {}, leader); assert.equal((await church("Stale", code)).status, 400); code = (await me(leader)).code;
  wrong = await church("Wrong", code); const w = await buy(wrong), join = await activate(wrong, w); await answers(w, 32);
  assert.equal((await call("DELETE", `/api/movement/churches/${wrong.id}`, undefined, leader)).status, 200);
  assert.equal((await call("GET", `/api/join/${join}`)).json.movementName, undefined);
  assert.equal((await close(wrong, w)).status, 200); assert.equal((await me(leader)).cycles[0].finished, 0);
});
await test("closing adds counts, never comments, and locks the church in", async () => {
  await answers(hopeWave, 40); assert.equal((await close(hope, hopeWave)).status, 200);
  view = await me(leader); const mine = view.churches.find((c: any) => c.churchId === hope.id);
  assert.equal(view.cycles[0].finished, 1); assert.equal(mine.responses, 40); assert.equal(mine.removable, false);
  assert.equal((await call("DELETE", `/api/movement/churches/${hope.id}`, undefined, leader)).status, 409);
  const [{ t }] = await q("SELECT running_total::text AS t FROM movement_cycles WHERE id = $1", [view.cycles[0].id]);
  assert.ok(t.length > 1000 && !t.includes("SECRETPHRASE")); assert.ok(!JSON.stringify(view).includes("running"));
});
await test("a failed movement total rolls the whole close back", async () => {
  await answers(graceWave, 35); const id = view.cycles[0].id, [{ running_total }] = await q("SELECT running_total FROM movement_cycles WHERE id = $1", [id]);
  await q("UPDATE movement_cycles SET running_total = '{\"version\": 999}' WHERE id = $1", [id]);
  assert.equal((await close(grace, graceWave)).status, 503); assert.equal(await storage.countResponsesByWave(graceWave), 35);
  await q("UPDATE movement_cycles SET running_total = $2 WHERE id = $1", [id, JSON.stringify(running_total)]);
  assert.equal((await close(grace, graceWave)).status, 200); assert.equal((await me(leader)).cycles[0].finished, 2);
});
const expire = (id: string) => q("UPDATE movement_cycles SET starts_on = $2, ends_on = $3 WHERE id = $1", [id, addDays(today, -366), addDays(today, -1)]);
await test("fewer than three churches: one six-month extension", async () => {
  const id = view.cycles[0].id; await expire(id); testOutbox.length = 0; await sweep();
  view = await me(leader); assert.equal(view.cycles[0].status, "short"); assert.equal(view.cycles[0].canExtend, true); assert.ok(testOutbox.some((m) => m.to === leaderEmail("a") && /fewer than three/.test(m.subject)));
  assert.equal((await call("POST", `/api/movement/cycles/${id}/extend`, {}, leader)).status, 200); assert.equal((await call("POST", `/api/movement/cycles/${id}/extend`, {}, leader)).status, 409);
  assert.equal((await me(leader)).cycles[0].endsOn, addMonths(addDays(today, -1), 6));
  await answers(oldWave, 33); assert.equal((await close(old, oldWave)).status, 200); assert.equal((await me(leader)).cycles[0].finished, 3);
});
await test("a storage failure keeps the total; the balance is invoiced once and the report waits for it", async () => {
  // Seven more churches that joined and paid bring the count to ten.
  for (let i = 0; i < 7; i++) await buy(await church(`Extra${i}`, code));
  const id = view.cycles[0].id; await q("UPDATE movement_cycles SET ends_on = $2 WHERE id = $1", [id, addDays(today, -1)]); await q("UPDATE survey_waves SET paid_at = $1 WHERE church_id IN (SELECT church_id FROM movement_churches WHERE movement_id = $2)", [new Date(Date.now() - 5 * 86400000).toISOString(), view.id]);
  failStorage = true; assert.equal((await sweep()).movementCycles.errors.length, 1); assert.ok((await q("SELECT running_total FROM movement_cycles WHERE id = $1", [id]))[0].running_total); failStorage = false;
  testOutbox.length = 0; assert.deepEqual((await sweep()).movementCycles.errors, []); await sweep();
  view = await me(leader); const c = view.cycles[0];
  assert.equal(c.status, "ended"); assert.equal(c.churchCount, 10); assert.equal(c.balanceCents, 70000); assert.equal(c.reportReady, false); assert.equal(c.debriefUrl, null);
  assert.equal(invoices.size, 1); const inv = invoices.get("in_1"); assert.equal(inv.subtotal, 70000); assert.equal(inv.sent, 1); assert.equal(inv.tax, "true"); assert.equal(inv.customer, "cus_mv");
  assert.equal((await q("SELECT running_total FROM movement_cycles WHERE id = $1", [id]))[0].running_total, null);
  assert.equal((await call("GET", `/api/movement/cycles/${id}/pdf-link?kind=report`, undefined, leader)).status, 404);
});
await test("reminders at 7 and 21 days, each once", async () => {
  const id = view.cycles[0].id; testOutbox.length = 0; const count = () => testOutbox.filter((m) => /is waiting/.test(m.subject)).length;
  await q("UPDATE movement_cycles SET ended_at = now() - interval '8 days' WHERE id = $1", [id]); await sweep(); await sweep(); assert.equal(count(), 1);
  await q("UPDATE movement_cycles SET ended_at = now() - interval '22 days' WHERE id = $1", [id]); await sweep(); await sweep(); assert.equal(count(), 2);
});
await test("payment releases the report; the leader never gets the Facilitator's Report", async () => {
  invoices.get("in_1").status = "paid"; view = await me(leader); view = await me(leader); const c = view.cycles[0]; assert.equal(c.status, "released");
  assert.equal(new URL(c.debriefUrl).searchParams.get("utm_content"), `movement:${c.id}`);
  for (const kind of ["report", "review", "themes"]) { const l = await call("GET", `/api/movement/cycles/${c.id}/pdf-link?kind=${kind}`, undefined, leader); assert.equal((await call("GET", l.json.url)).buf.subarray(0, 5).toString(), "%PDF-", kind); }
  assert.equal((await call("GET", `/api/movement/cycles/${c.id}/pdf-link?kind=facilitator`, undefined, leader)).status, 404);
  const l = await call("GET", `/api/admin/movements/cycles/${c.id}/pdf-link?kind=facilitator`, undefined, admin); assert.equal((await call("GET", l.json.url)).buf.subarray(0, 5).toString(), "%PDF-");
});
await test("a movement debrief booking is recorded on the movement only", async () => {
  const { handleCalendlyEvent } = await import("../server/calendly"), id = view.cycles[0].id;
  const body = (event: string) => ({ event, payload: { name: "Lee", email: `hope-${stamp}@example.test`, timezone: "America/Vancouver", tracking: { utm_content: `movement:${id}` }, scheduled_event: { name: "Debriefing Call", start_time: "2027-02-02T18:00:00Z" } } });
  assert.equal(await handleCalendlyEvent(body("invitee.created")), "booked"); assert.equal((await me(leader)).cycles[0].debriefBookedAt, "2027-02-02"); assert.equal((await storage.getWaveById(hopeWave))!.debriefBookedAt, null);
  assert.equal(await handleCalendlyEvent(body("invitee.canceled")), "canceled"); assert.equal((await me(leader)).cycles[0].debriefBookedAt, null);
});
await test("the next cycle costs the same, runs 24 months, and keeps the churches", async () => {
  assert.equal((await me(leader)).canStartNextCycle, true); assert.equal((await call("POST", "/api/movement/cycles", {}, leader)).status, 200);
  const s = Array.from(sessions.values()).pop(); assert.equal(s.amount_subtotal, 125000); s.payment_status = "paid"; s.status = "complete"; s.payment_intent = "pi2";
  view = await me(leader); assert.equal(view.cycles[1].status, "open"); assert.equal(view.cycles[1].endsOn, cycleEnd(today, 24)); assert.equal(view.code, code);
  assert.ok(view.churches.length >= 10); assert.equal(view.churches.find((c: any) => c.churchId === hope.id).status, "joined");
});
await test("a short cycle can be refunded, and a refused refund is retried", async () => {
  const b = (await makeMovement("b", { country: "GB" })).json.token, s = await payFor(b); assert.equal(s.currency, "gbp"); assert.equal(s.amount_subtotal, 62500);
  const id = (await me(b)).cycles[0].id; assert.equal((await call("POST", `/api/movement/cycles/${id}/refund`, {}, b)).status, 409); await expire(id); await sweep();
  assert.equal((await call("POST", `/api/movement/cycles/${id}/refund`, {}, leader)).status, 409);
  assert.equal((await call("POST", `/api/movement/cycles/${id}/refund`, {}, b)).status, 200); assert.equal((await me(b)).cycles[0].status, "refund_requested");
  failRefund = false; await sweep(); assert.equal((await me(b)).cycles[0].status, "refunded"); assert.equal(refunds.length, 1); assert.equal(refunds[0].amount, String(Math.round(62500 * 1.05)));
  await sweep(); assert.equal(refunds.length, 1);
});
await test("a pilot has a code before payment, and paying opens the full cycle with its churches", async () => {
  const email = leaderEmail("pilot"), start = (name: string, leaderEmail: string) => call("POST", "/api/admin/movements", { name, country: "CA", leaderName: "Pia Pilot", leaderEmail, expectedChurches: 30 }, admin);
  assert.equal((await call("POST", "/api/admin/movements", { name: "No" }, leader)).status, 401);
  testOutbox.length = 0; const made = await start(`Pilot ${stamp}`, email); assert.equal(made.status, 201, made.text); await settle();
  assert.equal((await start("Again", email)).status, 409);
  const reset = /movement\/reset\/([\w-]+)/.exec(JSON.stringify(testOutbox.filter((m) => m.to === email)))![1];
  assert.equal((await call("POST", "/api/movement/reset-password", { token: reset, password: "qa-password-2" })).status, 200);
  const t = (await call("POST", "/api/movement/login", { email, password: "qa-password-2" })).json.token; let v = await me(t); const id = v.cycles[0].id;
  assert.equal(v.cycles[0].status, "pilot"); assert.match(v.code, /^MOVE-/); assert.ok(v.invitation.body.includes(v.code)); assert.equal(v.canStartNextCycle, false);
  assert.equal((await call("POST", "/api/movement/training", { people: 2 }, t)).status, 409, "training still needs the setup fee");
  assert.equal((await call("POST", `/api/admin/movements/cycles/${id}/pilot`, {}, admin)).status, 409);
  const first = await church("Pilotone", v.code), w = await buy(first); assert.equal((await call("GET", `/api/join/${await activate(first, w)}`)).json.movementName, v.name);
  await answers(w, 32); assert.equal((await close(first, w)).status, 200);
  v = await me(t); assert.equal(v.cycles[0].finished, 1); assert.equal(v.churches[0].removable, false);
  assert.equal((await call("DELETE", `/api/movement/churches/${first.id}`, undefined, t)).status, 409);
  await q("UPDATE movement_cycles SET starts_on = $2 WHERE id = $1", [id, addDays(today, -90)]);
  await payFor(t); v = await me(t); const c = v.cycles[0];
  assert.deepEqual([c.status, c.startsOn, c.endsOn, c.finished, c.signedUp], ["open", addDays(today, -90), cycleEnd(today, 12), 1, 1]);
  assert.ok((await q("SELECT running_total FROM movement_cycles WHERE id = $1", [id]))[0].running_total, "pilot totals are kept");
});
await test("a later sign-up with the pilot code continues the same movement, and the code alone gives no access", async () => {
  const email = leaderEmail("handover"), next = leaderEmail("head-office"), name = `Handover ${stamp}`;
  assert.equal((await call("POST", "/api/admin/movements", { name, country: "CA", leaderName: "Hal Pilot", leaderEmail: email, expectedChurches: 30 }, admin)).status, 201);
  const [m] = await q("SELECT id, code FROM movements WHERE leader_email = $1", [email]), c = await church("Pilotthree", m.code), w = await buy(c);
  await activate(c, w); await answers(w, 32); assert.equal((await close(c, w)).status, 200);
  const signup = (leaderEmail: string, extra = {}) => makeMovement("x", { name, leaderEmail, ...extra });
  assert.equal((await signup(next)).status, 409, "same name without the code does not make a second record");
  assert.equal((await signup(next, { pilotCode: "MOVE-NOPE" })).status, 400);
  await settle(); testOutbox.length = 0; let r = await signup(next, { pilotCode: ` ${m.code.toLowerCase()} ` }); assert.equal(r.status, 202, r.text); assert.equal(r.json.token, undefined); await settle();
  assert.ok(testOutbox.some((x) => /continue a movement pilot/.test(x.subject))); assert.ok(!testOutbox.some((x) => x.to === next || x.to === email));
  const same = await signup(email, { pilotCode: m.code }); assert.equal(same.status, 202); assert.equal(same.json.message, r.json.message, "the reply does not reveal the leader's email"); await settle();
  assert.ok(testOutbox.some((x) => x.to === email && /password/.test(x.subject)));
  assert.equal((await call("POST", "/api/movement/login", { email, password: "qa-password-1" })).status, 401, "the typed password is not used");
  assert.equal((await call("PATCH", `/api/admin/movements/${m.id}/leader`, { leaderName: "Holly Head", leaderEmail: next }, leader)).status, 401);
  assert.equal((await call("PATCH", `/api/admin/movements/${m.id}/leader`, { leaderName: "Holly Head", leaderEmail: leaderEmail("a") }, admin)).status, 409);
  assert.equal((await call("PATCH", `/api/admin/movements/${m.id}/leader`, { leaderName: "Holly Head", leaderEmail: next }, admin)).status, 200); await settle();
  const reset = /movement\/reset\/([\w-]+)/.exec(JSON.stringify(testOutbox.filter((x) => x.to === next)))![1];
  assert.equal((await call("POST", "/api/movement/reset-password", { token: reset, password: "qa-password-3" })).status, 200);
  const t = (await call("POST", "/api/movement/login", { email: next, password: "qa-password-3" })).json.token;
  await payFor(t); const v = await me(t);
  assert.deepEqual([v.id, v.code, v.cycles.length, v.cycles[0].status, v.cycles[0].finished, v.churches.length], [m.id, m.code, 1, "open", 1, 1]);
  assert.equal((await church("Wholemovement", m.code)).status, 201);
});
await test("an unpaid pilot ends, deletes its totals and can still be paid for later", async () => {
  const token = (await makeMovement("late-pilot")).json.token; let v = await me(token); const id = v.cycles[0].id;
  assert.equal((await call("POST", `/api/admin/movements/cycles/${id}/pilot`, {}, admin)).status, 200); v = await me(token); const c = await church("Pilottwo", v.code), w = await buy(c);
  await activate(c, w); await answers(w, 32); assert.equal((await close(c, w)).status, 200);
  await q("UPDATE movement_cycles SET ends_on = $2 WHERE id = $1", [id, addDays(today, 10)]); testOutbox.length = 0; await sweep(); await sweep();
  assert.equal(testOutbox.filter((m) => m.to === leaderEmail("late-pilot") && /pilot ends on/.test(m.subject)).length, 1);
  await expire(id); assert.deepEqual((await sweep()).movementCycles.errors, []); v = await me(token);
  assert.deepEqual([v.cycles[0].status, v.cycles[0].finished, v.cycles[0].responses], ["pending_payment", 0, 0]); assert.equal(v.invitation, null);
  assert.equal((await q("SELECT running_total FROM movement_cycles WHERE id = $1", [id]))[0].running_total, null); assert.equal((await church("Toolate", v.code)).status, 400);
  await payFor(token); v = await me(token); assert.equal(v.cycles[0].status, "open"); assert.equal(v.cycles[0].startsOn, today); assert.equal((await church("Intime", v.code)).status, 201);
});
await test("Admin movement pages are closed to church and movement sign-ins", async () => {
  for (const t of [undefined, leader, hope.token]) assert.equal((await call("GET", "/api/admin/movements", undefined, t)).status, 401);
  assert.ok((await call("GET", "/api/admin/movements", undefined, admin)).json.movements.length >= 2);
});
await q("DELETE FROM movements WHERE leader_email LIKE $1", [`leader-%-${stamp}@example.test`]);
console.log(`\nmovement-qa: ${passed} checks passed`);
process.exit(0);
