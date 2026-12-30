// Multi-site churches, end to end: purchase, campus codes, reports, campus
// leader access and refunds. Local jj_preview database ONLY; Stripe and report
// storage are local stubs and mail is captured in memory.
//   MAILER_TEST_OUTBOX=1 ADMIN_KEY=qa-admin-key ADMIN_USERNAME=admin DATABASE_URL=postgres://jj:jj@localhost:5432/jj_preview npx tsx script/multi-site-qa.ts
import assert from "node:assert/strict";
import express from "express";
import { createServer, type IncomingMessage } from "node:http";
import WebSocket from "ws";
import { ITEM_CODES } from "../shared/schema";
import { campusReportRows, chooseReportedCampuses } from "../shared/multiSite";

const url = new URL(process.env.DATABASE_URL!);
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/jj_preview", "QA is restricted to the local jj_preview database");
assert.equal(process.env.MAILER_TEST_OUTBOX, "1", "Set MAILER_TEST_OUTBOX=1");
if (!globalThis.WebSocket) (globalThis as any).WebSocket = WebSocket;

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => { await fn(); passed++; console.log("  ✓", name); };

// ---- Privacy rules ----------------------------------------------------------
const pick = (...counts: number[]) => { const m = chooseReportedCampuses(counts.map((count, i) => ({ id: String(i), count }))); return counts.map((_, i) => m.get(String(i))); };
await test("a campus without a report can never be worked out by subtraction", () => {
  assert.deepEqual(pick(40, 30), ["reported", "reported"]);
  assert.deepEqual(pick(40, 35, 29), ["reported", "withheld", "below_minimum"]);
  assert.deepEqual(pick(40, 35, 12, 9), ["reported", "reported", "below_minimum", "below_minimum"]);
  assert.deepEqual(pick(40, 35, 4, 3), ["reported", "withheld", "below_minimum", "below_minimum"]);
  assert.deepEqual(pick(40, 35, 0), ["reported", "reported", "below_minimum"]);
  assert.deepEqual(pick(40, 12), ["withheld", "below_minimum"]);
});
await test("small demographic groups are not exposed by subtraction", () => {
  const people = (campusId: string, gender: string, n: number, extra = {}) => Array.from({ length: n }, () => ({ campusId, gender, ...extra }));
  // Women: 20 at A, 4 at B. A's figure plus the overall figure would reveal B's 4.
  const out = campusReportRows([...people("A", "Female", 20), ...people("A", "Male", 20), ...people("B", "Female", 4), ...people("B", "Male", 30)], ["A", "B"]);
  assert.equal(out.get("A")!.filter((r) => r.gender === "Female").length, 0);
  assert.equal(out.get("A")!.filter((r) => r.gender === "Male").length, 20);
  assert.equal(out.get("B")!.filter((r) => r.gender === "Male").length, 30);
  const lists = campusReportRows([...people("A", "Male", 30, { raceEthnicity: '["X","Y"]' }), ...people("B", "Male", 30), ...people("B", "Male", 3, { raceEthnicity: '["X"]' })], ["A", "B"]);
  assert.equal(lists.get("A")![0].raceEthnicity, '["Y"]');
});

// ---- Stubs --------------------------------------------------------------------
const sessions = new Map<string, any>(), refunds: any[] = [], objects = new Map<string, Buffer>();
let failRefund = true;
const read = async (req: IncomingMessage) => { const c: Buffer[] = []; for await (const x of req) c.push(Buffer.from(x)); return Buffer.concat(c); };
const stub = createServer(async (req, res) => {
  const body = await read(req), path = req.url!;
  const json = (v: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
  const key = path.split("/church-reports/")[1]?.split("?")[0];
  if (key) {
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
    const s = { id: `cs_ms_${Date.now()}_${sessions.size}`, url: "https://checkout.stripe.test/x", status: "open", payment_status: "unpaid", amount_subtotal: subtotal, amount_total: Math.round(subtotal * 1.05), currency: form.get("line_items[0][price_data][currency]"), automatic_tax: { enabled: true }, payment_intent: null as string | null, items };
    sessions.set(s.id, s); return json(s);
  }
  if (req.method === "POST" && path === "/v1/refunds") {
    if (failRefund) return json({ error: { message: "synthetic refusal" } }, 402);
    refunds.push({ ...Object.fromEntries(form), key: req.headers["idempotency-key"] }); return json({ id: `re_${refunds.length}` });
  }
  const s = sessions.get(path.split("/").pop()!);
  return s ? json(s) : json({ error: { message: "not found" } }, 404);
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${(stub.address() as any).port}`;
Object.assign(process.env, { SUPABASE_URL: stubUrl, SUPABASE_SERVICE_ROLE_KEY: "synthetic-local-storage-emulator-only", CUSTOM_CRED_API_STRIPE_COM_URL: stubUrl, CUSTOM_CRED_API_STRIPE_COM_TOKEN: "sk_test_stub", APP_BASE_URL: "https://app.example.test", CAMPUS_DEBRIEF_CALENDLY_URL: "https://calendly.example.test/campus" });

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
const signup = await call("POST", "/api/churches/signup", { name: `Many Sites ${stamp}`, primaryContactName: "Pat Example", primaryContactEmail: `sites-${stamp}@example.test`, region: "British Columbia", password: "qa-password-1", confirmDifferentChurch: true });
assert.equal(signup.status, 201, signup.text);
const holder = signup.json.token as string;
const campusesIn = [
  { name: "North", adults: 100, leaderName: "Nia North", leaderEmail: "nia@example.test", debrief: true },
  { name: "Central", adults: 60, debrief: false },
  { name: "South", adults: 40, debrief: true },
  { name: "West", adults: 20, debrief: false },
];
let wave: any, sites: any[] = [];
const refresh = async (token = holder) => { wave = (await call("GET", `/api/waves/${wave.id}`, undefined, token)).json.wave; return wave; };

await test("campuses are checked before checkout", async () => {
  const bad = async (campuses: unknown) => assert.equal((await call("POST", "/api/waves", { label: "x", campuses }, holder)).status, 400);
  await bad([campusesIn[0]]); await bad([campusesIn[0], { ...campusesIn[1], name: "north" }]); await bad([campusesIn[0], { name: "B", adults: 0 }]); await bad("no");
});
await test("price is the combined standard price plus campus and debrief fees", async () => {
  // The client total is ignored; 220 combined adults is the 201 to 400 tier.
  const r = await call("POST", "/api/waves", { label: "Spring", minSampleSize: 16, campuses: campusesIn }, holder);
  assert.equal(r.status, 201, r.text); wave = r.json.wave;
  const s = Array.from(sessions.values()).pop();
  assert.deepEqual(s.items, ["1x79900", "4x20000", "2x20000"]);
  assert.equal(wave.priceCents, 79900 + 80000 + 40000);
  assert.equal(wave.minSampleSize, 220);
  assert.ok((await refresh()).campuses.every((c: any) => c.joinCode === null), "no codes before payment");
  assert.ok(wave.campuses.every((c: any) => c.debriefBookingUrl === null), "no debrief link before payment");
  s.payment_status = "paid"; s.payment_intent = "pi_ms";
  assert.equal((await call("GET", `/api/waves/${wave.id}/payment-status`, undefined, holder)).json.wave.paymentStatus, "paid");
  sites = (await refresh()).campuses;
  assert.equal(new Set(sites.map((c) => c.joinCode)).size, 4);
  assert.equal(wave.joinCode, null, "the church is never shown a code that would not work");
});
await test("campus details can change before the first response, within the range bought", async () => {
  const edit = (i: number, body: unknown) => call("PATCH", `/api/waves/${wave.id}/campuses/${sites[i].id}`, body, holder);
  assert.equal((await edit(0, { adults: 400 })).status, 409);
  assert.equal((await edit(1, { name: "North" })).status, 400);
  const ok = await edit(3, { adults: 18, name: "Westside", leaderName: "Wes" });
  assert.equal(ok.status, 200, ok.text); assert.equal(ok.json.minSampleSize, 218); assert.equal(ok.json.campuses[3].name, "Westside");
});
const plan = { minSampleSize: 9999, opensAt: "2026-12-01", closesAt: "2099-01-31" };
await test("starting the survey keeps the campus total, and Core Leaders stays off", async () => {
  await call("PATCH", `/api/admin/waves/${wave.id}/journey`, { orientationCompleted: true }, admin);
  const plan0 = (await call("GET", "/api/churches/plan", undefined, holder)).json;
  const r = await call("POST", `/api/waves/${wave.id}/confirm-plan`, { ...(plan0.plan ?? {}), ...plan }, holder);
  assert.equal(r.status, 200, r.text); assert.equal(r.json.wave.minSampleSize, 218);
  assert.equal((await call("PATCH", `/api/admin/waves/${wave.id}/core-leaders`, { enabled: true }, admin)).status, 409);
});
const answer = (i: number) => ({ ...Object.fromEntries(ITEM_CODES.map((k, n) => [k, 1 + (n * 7 + i) % 5])), journeyPre: 3, journeyPost: 3 + i % 2, spiritualChange: 1 + i % 3, gender: i % 2 ? "Male" : "Female", ageGroup: "30-39", commentText: i % 5 === 0 ? "I have grown through my small group this year." : null });
await test("only campus codes accept answers, and the campus is recorded", async () => {
  const parentCode = (await storage.getWaveById(wave.id))!.joinCode;
  assert.equal((await call("GET", `/api/join/${parentCode}`)).status, 404);
  const join = await call("GET", `/api/join/${sites[0].joinCode.toLowerCase()}`);
  assert.equal(join.json.campusName, "North"); assert.equal(join.json.churchName, `Many Sites ${stamp}`);
  await assert.rejects(saveChurchResponse(wave.id, answer(0) as any), { status: 404 });
  await assert.rejects(saveChurchResponse("preview-paid", { ...answer(0), campusId: sites[0].id } as any));
  let seq = 0;
  for (const [i, n] of [40, 34, 32, 8].entries()) for (let k = 0; k < n; k++) await saveChurchResponse(wave.id, { ...answer(seq++), campusId: sites[i].id } as any);
  assert.deepEqual((await refresh()).campuses.map((c: any) => c.count), [40, 34, 32, 8]);
  assert.equal((await call("PATCH", `/api/waves/${wave.id}/campuses/${sites[0].id}`, { adults: 90 }, holder)).status, 409, "adults lock with the first response");
});
let leader = "";
await test("a campus leader joins through an invite tied to one campus", async () => {
  const listed = (await call("GET", "/api/churches/team", undefined, holder)).json.campuses;
  assert.equal(listed.length, 4);
  assert.equal((await call("POST", "/api/churches/team", { name: "X", email: `x-${stamp}@example.test`, campusId: "someone-elses" }, holder)).status, 400);
  testOutbox.length = 0;
  const r = await call("POST", "/api/churches/team", { name: "Nia North", email: `nia-${stamp}@example.test`, campusId: sites[0].campusId, makeCoordinator: true }, holder);
  assert.equal(r.status, 201, r.text);
  const mail = JSON.stringify(testOutbox); assert.match(mail, /North campus/);
  const token = /church\/join\/([\w-]+)/.exec(mail)![1];
  leader = (await call("POST", "/api/churches/team/accept", { token, password: "qa-password-2" })).json.token;
  const mine = (await call("GET", "/api/waves", undefined, leader)).json.waves;
  assert.equal(mine.length, 1); assert.equal(mine[0].priceCents, undefined); assert.equal(mine[0].stripeCheckoutSessionId, undefined);
  assert.deepEqual(mine[0].campuses.map((c: any) => c.name), ["North"]);
});

let ms = 0;
await test("closing saves one report set per eligible campus and purges every answer", async () => {
  testOutbox.length = 0; const t = Date.now();
  const r = await call("POST", `/api/waves/${wave.id}/close`, {}, holder); ms = Date.now() - t;
  assert.equal(r.status, 200, r.text); await settle();
  assert.equal(await storage.countResponsesByWave(wave.id), 0);
  await refresh();
  assert.deepEqual(wave.campuses.map((c: any) => c.reportStatus), ["reported", "reported", "withheld", "below_minimum"]);
  assert.deepEqual(wave.campuses.map((c: any) => c.count), [40, 34, 32, 8]);
  assert.deepEqual(wave.campuses.map((c: any) => c.hasReportPdf), [true, true, false, false]);
  const notice = testOutbox.find((m: any) => /Campus refund due/.test(m.subject)) as any;
  assert.ok(notice); assert.match(notice.text, /South: 400\.00 CAD/); assert.match(notice.text, /Westside: 200\.00 CAD/);
});
await test("the church can open campus reports but not campus review files", async () => {
  for (const f of ["report.pdf", "comments-report.pdf", "comments-wordcloud.pdf"]) {
    const r = await call("GET", `/api/waves/${wave.id}/campuses/${sites[1].id}/${f}`, undefined, holder);
    assert.equal(r.status, 200, `${f} ${r.text}`); assert.equal(r.buf.subarray(0, 5).toString(), "%PDF-");
  }
  assert.equal((await call("GET", `/api/waves/${wave.id}/campuses/${sites[2].id}/report.pdf`, undefined, holder)).status, 404);
  assert.equal((await call("GET", `/api/waves/${wave.id}/campuses/${sites[1].id}/facilitator.pdf`, undefined, holder)).status, 404);
  const link = await call("GET", `/api/waves/${wave.id}/campuses/${sites[1].id}/pdf-link?kind=report`, undefined, holder);
  assert.equal((await call("GET", link.json.url)).buf.subarray(0, 5).toString(), "%PDF-");
  assert.equal((await call("GET", `/api/waves/${wave.id}/campuses/${sites[1].id}/pdf-link?kind=facilitator`, undefined, holder)).status, 400);
});
await test("the campus debrief link is sent only for a paid debrief that is ready to book", async () => {
  const link = "https://calendly.example.test/campus";
  assert.deepEqual((await refresh()).campuses.map((c: any) => c.debriefBookingUrl), [`${link}?utm_source=jesus-journey&utm_content=campus%3A${sites[0].id}`, null, null, null]);
  assert.ok(!(await call("GET", "/api/config/booking")).text.includes(link), "never in the public booking settings");
});
await test("a campus booking fills in that campus's date and nothing else", async () => {
  const { handleCalendlyEvent } = await import("../server/calendly");
  const send = (event: string, o: { tag?: string; email?: string; day?: string; rescheduled?: boolean } = {}) => handleCalendlyEvent({ event, payload: { name: "Pat", email: o.email ?? "someone@example.test", timezone: "America/Vancouver", rescheduled: o.rescheduled,
    tracking: o.tag ? { utm_content: `campus:${o.tag}` } : {}, scheduled_event: { name: "Jesus Journey Campus Debrief", start_time: `2027-02-${o.day ?? "02"}T18:00:00Z` } } });
  const dates = async () => (await refresh()).campuses.map((c: any) => c.debriefBookedAt), none = [null, null, null, null], main = (await refresh()).debriefBookedAt;
  const tag = sites[0].id;
  assert.equal(await send("invitee.created", { tag }), "booked"); assert.deepEqual(await dates(), ["2027-02-02", null, null, null]);
  assert.equal(await send("invitee.created", { tag, day: "09" }), "rescheduled");
  assert.equal(await send("invitee.canceled", { tag, rescheduled: true }), "ignored");
  assert.equal(await send("invitee.canceled", { tag }), "canceled"); assert.deepEqual(await dates(), ["2027-02-09", null, null, null], "an old booking never clears a newer date");
  assert.equal(await send("invitee.canceled", { tag, day: "09" }), "canceled"); assert.deepEqual(await dates(), none);
  for (const i of [1, 2]) assert.equal(await send("invitee.created", { tag: sites[i].id }), "unmatched", "not bought, or no report");
  assert.equal(await send("invitee.created"), "unmatched"); assert.deepEqual(await dates(), none);
  const [{ email }] = (await pool.query("SELECT primary_contact_email AS email FROM churches WHERE id = $1", [wave.churchId])).rows;
  assert.equal(await send("invitee.created", { email: email.toUpperCase() }), "booked", "found by email when only one campus fits");
  assert.equal(await send("invitee.canceled", { email }), "canceled"); assert.deepEqual(await dates(), none);
  assert.equal((await refresh()).debriefBookedAt, main, "the main debrief is untouched");
});
await test("a campus leader reaches only their campus and the overall report", async () => {
  const w = `/api/waves/${wave.id}`, own = `${w}/campuses/${sites[0].id}`, other = `${w}/campuses/${sites[1].id}`;
  for (const p of ["/api/churches/me", w, `${w}/report`, `${w}/report.pdf`, `${w}/pdf-link?kind=report`, `${own}/report.pdf`, `${own}/comments-report.pdf`, `${own}/pdf-link?kind=comments`]) assert.equal((await call("GET", p, undefined, leader)).status, 200, p);
  for (const p of [`${w}/comments-report.pdf`, `${w}/comments-wordcloud.pdf`, `${w}/pdf-link?kind=comments`, `${w}/pdf-link?kind=report&kind=comments`, `${w}/participation`, `${w}/timeline`, `${other}/report.pdf`, `${other}/comments-report.pdf`, `${other}/pdf-link?kind=report`, "/api/churches/team", "/api/churches/plan"]) assert.equal((await call("GET", p, undefined, leader)).status, 403, p);
  for (const [m, p] of [["PATCH", "/api/churches/me"], ["POST", "/api/waves"], ["POST", `${w}/close`], ["POST", "/api/churches/team"], ["PATCH", own]]) assert.equal((await call(m, p, {}, leader)).status, 403, `${m} ${p}`);
});
await test("Admin opens every campus file and records the campus debrief", async () => {
  const a = `/api/admin/waves/${wave.id}/campuses`;
  for (const f of ["report.pdf", "comments-report.pdf", "survey-review.pdf", "facilitator.pdf"]) assert.equal((await call("GET", `${a}/${sites[0].id}/${f}`, undefined, admin)).buf.subarray(0, 5).toString(), "%PDF-", f);
  assert.equal((await call("PATCH", `${a}/${sites[0].id}/debrief`, { bookedAt: "2027-02-01", completed: true }, admin)).status, 200);
  assert.equal((await call("PATCH", `${a}/${sites[1].id}/debrief`, { completed: true }, admin)).status, 409, "not bought");
  assert.equal((await call("PATCH", `${a}/${sites[2].id}/debrief`, { completed: true }, admin)).status, 409, "no report");
  const entry = (await call("GET", "/api/admin/churches", undefined, admin)).json.churches.flatMap((c: any) => c.waves).find((e: any) => e.wave.id === wave.id);
  assert.deepEqual(entry.campuses.map((c: any) => c.refundDueCents), [0, 0, 40000, 20000]);
  assert.ok(entry.campuses[0].debriefCompletedAt);
  assert.equal((await refresh()).campuses[0].debriefBookingUrl, null, "gone once booked");
});
await test("a campus refund includes tax, is made once, and a refusal records nothing", async () => {
  const p = (i: number) => `/api/admin/waves/${wave.id}/campuses/${sites[i].id}/refund`;
  assert.equal((await call("POST", p(2), {}, admin)).status, 502);
  failRefund = false;
  assert.equal((await call("POST", p(2), {}, admin)).json.amountCents, 42000);
  assert.equal((await call("POST", p(2), {}, admin)).status, 409);
  assert.equal((await call("POST", p(0), {}, admin)).status, 409);
  const both = await Promise.all([call("POST", p(3), {}, admin), call("POST", p(3), {}, admin)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(refunds.length, 2); assert.equal(refunds[0].payment_intent, "pi_ms"); assert.equal(refunds[0].amount, "42000");
  assert.equal((await call("POST", p(3), {}, holder)).status, 401);
});
await test("a later survey keeps each campus's identity", async () => {
  const r = await call("POST", "/api/waves", { label: "Next", campuses: [{ name: "north", adults: 100 }, { name: "East", adults: 50 }] }, holder);
  assert.equal(r.status, 201, r.text);
  const next = (await call("GET", `/api/waves/${r.json.wave.id}`, undefined, holder)).json.wave.campuses;
  assert.equal(next[0].campusId, sites[0].campusId); assert.equal(next[0].leaderName, "Nia North");
  assert.ok(!sites.some((s) => s.campusId === next[1].campusId));
});
if (process.env.JJ_QA_SAVE_DIR) { const { writeFileSync } = await import("node:fs"); for (const [k, v] of Array.from(objects)) writeFileSync(`${process.env.JJ_QA_SAVE_DIR}/${k.replace(/[^\w.-]/g, "_")}`, v); }
console.log(`Multi-site QA: ${passed} checks passed (close took ${(ms / 1000).toFixed(1)}s)`);
server.close(); stub.close(); await pool.end(); process.exit(0);
