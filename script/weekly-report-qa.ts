// Weekly report: what appears, who sees it, Done, and one Monday email each. Local test database only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";
if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? "") || !process.env.MAILER_TEST_OUTBOX) throw new Error("Run against a local database with MAILER_TEST_OUTBOX=1.");
Object.assign(process.env, { APP_BASE_URL: "https://app.example.test", INTERNAL_CRON_SECRET: "cron" });
const { ensureBootstrapped, pool, db } = await import("../server/storage") as any;
const { registerRoutes } = await import("../server/routes");
const { testOutbox, setTestFailures } = await import("../server/mailer") as any;
const { createAdminSession } = await import("../server/auth") as any;
const { churches, surveyWaves } = await import("../shared/schema");
const w = await import("../server/weeklyReport");
await ensureBootstrapped();
const q = (t: string, v: unknown[] = []) => pool.query(t, v).then((r: any) => r.rows);
const app = express(); app.use(express.json()); const server = createServer(app); await registerRoutes(server, app); await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const call = async (method: string, path: string, body?: unknown, token?: string) => { const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch {} return { status: r.status, json, text }; };
let passed = 0; const test = async (name: string, fn: () => unknown) => { await fn(); passed++; console.log(`ok - ${name}`); };
const tag = randomUUID().slice(0, 6), ids: string[] = [], people: string[] = [], T = "2027-01-04", at = (d: string) => `${d}T19:00:00Z`;
const person = async (name: string, role = "admin") => { const id = randomUUID(); people.push(id); await q("INSERT INTO admin_users (id, name, email, password_hash, role) VALUES ($1,$2,$3,'x',$4)", [id, name, `${name.split(" ")[0].toLowerCase()}-${tag}@example.test`, role]); return id; };
const anna = await person("Anna Able"), ben = await person("Bea Baker"), idle = await person("Ida Idle");
const church = async (name: string, wave: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => {
  const id = `wk-${tag}-${ids.length}`; ids.push(id);
  await db.insert(churches).values({ id, name: `${name} ${tag}`, primaryContactName: "Pat", primaryContactEmail: `${id}@example.test`, communityCode: id, passwordHash: "x", assignedAdminId: anna, createdAt: new Date(at("2026-12-20")), ...extra });
  if (wave) await db.insert(surveyWaves).values({ id: `w-${id}`, churchId: id, label: "QA", status: "not_started", paymentStatus: "paid", paidAt: at("2026-12-01"), joinCode: `J-${id}`, minSampleSize: 100, ...wave });
  return id;
};
const answers = async (id: string, n: number, day: string) => { for (let i = 0; i < n; i++) { const r = randomUUID(); await q("INSERT INTO respondents (id, wave_id, entry_mode) VALUES ($1,$2,'church_group')", [r, `w-${id}`]); await q("INSERT INTO responses (respondent_id, wave_id, created_at) VALUES ($1,$2,$3)", [r, `w-${id}`, at(day)]); } };
const live = { status: "live", orientationCompletedAt: new Date(at("2026-12-10")), activatedAt: new Date(at("2026-12-15")), opensAt: "2026-12-15" };
const closed = { status: "closed", orientationCompletedAt: new Date(at("2026-10-01")), activatedAt: new Date(at("2026-10-05")) };

const c: Record<string, string> = {
  registered: await church("Registered", null), recent: await church("Recent", null, { createdAt: new Date(at("2026-12-30")) }),
  unassigned: await church("Unassigned", { paidAt: at("2027-01-02") }, { assignedAdminId: null }),
  wait: await church("Wait", { paidAt: at("2026-12-28") }), urgent: await church("Urgent", { paidAt: at("2026-12-20") }), fresh: await church("Fresh", { paidAt: at("2027-01-02") }),
  today: await church("Today", { orientationBookedAt: T }), soon: await church("Soon", { orientationBookedAt: "2027-01-13" }), missed: await church("Missed", { orientationBookedAt: "2027-01-03" }),
  launch: await church("Launch", { orientationCompletedAt: new Date(at("2026-12-20")), opensAt: "2027-01-03" }), launchLate: await church("LaunchLate", { orientationCompletedAt: new Date(at("2026-12-20")), opensAt: "2026-12-30" }),
  low: await church("Low", { ...live, closesAt: "2027-01-08" }), track: await church("Track", { ...live, closesAt: "2027-01-22" }), quiet: await church("Quiet", { ...live, closesAt: "2027-01-22" }), over: await church("Over", { ...live, minSampleSize: 16, closesAt: "2027-01-22" }), past: await church("Past", { ...live, closesAt: "2027-01-02" }),
  debrief3: await church("DebriefWait", { ...closed, closedAt: at("2026-12-30"), reportGeneratedAt: at("2026-12-30") }), debrief10: await church("DebriefLate", { ...closed, closedAt: at("2026-12-24"), reportGeneratedAt: at("2026-12-24") }),
  followup: await church("Followup", { ...closed, closedAt: at("2026-12-20"), reportGeneratedAt: at("2026-12-20"), debriefCompletedAt: new Date(at("2027-01-01")) }),
  checkin: await church("Checkin", { ...closed, closedAt: at("2026-11-20"), reportGeneratedAt: at("2026-11-20"), debriefCompletedAt: new Date(at("2026-12-01")) }), checkinLate: await church("CheckinLate", { ...closed, closedAt: at("2026-11-01"), reportGeneratedAt: at("2026-11-01"), debriefCompletedAt: new Date(at("2026-11-15")) }),
  repeat: await church("Repeat", { ...closed, closedAt: at("2025-06-30"), reportGeneratedAt: at("2025-06-30"), debriefCompletedAt: new Date(at("2025-07-05")) }),
  growth: await church("Growth", { ...closed, closedAt: at("2026-12-30"), reportGeneratedAt: at("2027-01-03") }, { growthPlanInterestAt: new Date(at("2026-12-31")) }),
  other: await church("Other", { paidAt: at("2026-12-20") }, { assignedAdminId: ben }), legacy: await church("Legacy", { paidAt: at("2026-12-20") }, { primaryContactEmail: `legacy+${tag}@example.test` }),
};
await answers(c.low, 38, "2027-01-03"); await answers(c.track, 61, "2027-01-03"); await answers(c.quiet, 55, "2026-12-30"); await answers(c.over, 17, "2027-01-03"); await answers(c.past, 60, "2027-01-03");
const site = randomUUID(); await q("INSERT INTO campuses (id, church_id, name) VALUES ($1,$2,'West')", [site, c.growth]);
await q("INSERT INTO wave_campuses (id, wave_id, campus_id, name, join_code, adults, fee_cents, debrief_fee_cents, report_status) VALUES ($1,$2,$1,'West',$1,50,20000,0,'below_minimum')", [site, `w-${c.growth}`]);
const where = (r: any, id: string) => ["now", "calls", "waiting", "upcoming"].flatMap((s) => r[s].filter((i: any) => i.churchId === id).map((i: any) => `${s}:${i.key.split(":")[0]}`)).sort();
const items = (r: any) => [...r.now, ...r.calls, ...r.waiting, ...r.upcoming];

await test("each date puts a church in the right part of the owner's list", async () => {
  const r = await w.weeklyReport(null, T), expect: Record<string, string[]> = {
    registered: ["waiting:registration"], recent: [], unassigned: ["now:assign"], wait: ["waiting:orientation"], urgent: ["now:orientation"], fresh: [], today: ["calls:orientation"], soon: ["upcoming:orientation"], missed: ["now:orientation"],
    launch: ["waiting:launch"], launchLate: ["now:launch"], low: ["now:low"], track: ["upcoming:close"], quiet: ["now:quiet", "upcoming:close"], over: ["now:overcount", "upcoming:close"], past: ["now:close"],
    debrief3: ["waiting:debrief"], debrief10: ["now:debrief"], followup: ["now:followup"], checkin: ["now:followup", "upcoming:checkin"], checkinLate: ["now:checkin", "now:followup"], repeat: ["now:checkin", "now:followup", "upcoming:repeat"], growth: ["now:growth", "now:refund"], legacy: [],
  };
  for (const [name, want] of Object.entries(expect)) assert.deepEqual(where(r, c[name]), want, name);
  assert.equal(items(r).find((i: any) => i.churchId === c.low).who, "Anna"); assert.equal(items(r).find((i: any) => i.churchId === c.unassigned).who, "You");
  assert.match(items(r).find((i: any) => i.churchId === c.followup).why, /due January 5/, "two business days skip the weekend");
  assert.match(items(r).find((i: any) => i.churchId === c.repeat && i.key.startsWith("checkin")).why, /July 5, 2025/, "an old date shows its year");
  assert.ok(r.money.some((m: any) => /December 2026 Stripe/.test(m.detail)));
});
await test("a facilitator sees assigned churches and no owner-only items or money", async () => {
  const r = await w.weeklyReport(anna, T), text = w.renderWeekly(r).html + JSON.stringify(r);
  for (const id of [c.other, c.unassigned, c.legacy]) assert.deepEqual(where(r, id), []);
  assert.deepEqual(where(r, c.growth), []); assert.ok(!/Refund|Growth Plan|Bookkeeping|Stripe|Other |Unassigned|Bea/.test(text)); assert.equal(r.owner, false);
  const fac = createAdminSession({ id: anna, sessionVersion: 0 }); assert.equal((await call("GET", "/api/admin/weekly")).status, 401);
  const got = await call("GET", "/api/admin/weekly", undefined, fac); assert.equal(got.status, 200, got.text); assert.ok(!got.text.includes(c.other));
});
await test("Done works only for your own list, only where offered, and can be undone", async () => {
  const fac = createAdminSession({ id: anna, sessionVersion: 0 }), other = createAdminSession({ id: ben, sessionVersion: 0 }), key = `checkin:w-${c.checkinLate}`, post = (k: string, t: string, done = true) => call("POST", "/api/admin/weekly/done", { key: k, done }, t).then((r) => r.status);
  assert.equal(await post(key, other), 404); assert.equal(await post(`orientation:w-${c.urgent}`, fac), 404); assert.equal(await post("nonsense", fac), 404); assert.equal(await post(`growth:${c.growth}:2026-12-31`, fac), 404);
  assert.equal(await post(key, fac), 200); assert.deepEqual(where(await w.weeklyReport(null, T), c.checkinLate), ["now:followup"]);
  assert.equal(await post(key, other, false), 404); assert.equal(await post(key, fac, false), 200); assert.ok(where(await w.weeklyReport(null, T), c.checkinLate).includes("now:checkin"));
});
await test("Monday from 6:00 a.m. Pacific, summer and winter, and no other time", () => {
  for (const [iso, want] of [["2027-01-04T12:59:00Z", null], ["2027-01-04T13:00:00Z", "2027-01-04"], ["2027-01-05T06:59:00Z", "2027-01-04"], ["2027-01-05T07:00:00Z", null], ["2027-07-05T13:00:00Z", "2027-07-05"], ["2027-01-03T20:00:00Z", null]] as const) assert.equal(w.weeklySendDay(new Date(iso)), want, iso);
});
await test("each person gets one email a week, with boxes to tick and no results", async () => {
  await q("DELETE FROM payout_emails WHERE idempotency_key LIKE 'weekly:%'"); testOutbox.length = 0;
  assert.equal((await w.sendWeeklyReports(new Date("2027-01-03T15:00:00Z"))).sent, 0);
  await Promise.all([w.sendWeeklyReports(new Date("2027-01-04T13:05:00Z")), w.sendWeeklyReports(new Date("2027-01-04T13:05:00Z"))]); await w.sendWeeklyReports(new Date("2027-01-04T18:00:00Z"));
  const to = (n: string) => testOutbox.filter((m: any) => m.to === `${n}-${tag}@example.test`);
  assert.equal(to("anna").length, 1); assert.equal(to("bea").length, 1); assert.equal(to("ida").length, 0, "no churches yet, so no email");
  const { internalNotificationsEmail } = await import("../server/journeyConfig"); const mine = testOutbox.filter((m: any) => m.to === internalNotificationsEmail()); assert.equal(mine.length, 1);
  assert.match(mine[0].subject, /^Your Jesus Journey week, January 4: \d+ to do now$/); assert.ok(mine[0].html.includes("&#9744;") && mine[0].text.includes("[ ] ")); assert.ok(!mine[0].html.includes("<script"));
  testOutbox.length = 0; await w.sendWeeklyReports(new Date("2027-01-11T13:05:00Z")); assert.equal(to("anna").length, 1);
});
await test("a church name cannot add markup to the email", async () => { await q("UPDATE churches SET name = '<img src=x>' WHERE id = $1", [c.urgent]); assert.ok(!w.renderWeekly(await w.weeklyReport(null, T)).html.includes("<img")); });
if (process.env.KEEP) { await q("UPDATE churches SET name = 'Urgent Church' WHERE id = $1", [c.urgent]); (await import("node:fs")).writeFileSync("/tmp/weekly-owner.html", w.renderWeekly(await w.weeklyReport(null, T)).html); (await import("node:fs")).writeFileSync("/tmp/weekly-fac.html", w.renderWeekly(await w.weeklyReport(anna, T)).html); console.log("kept"); process.exit(0); }
await q("DELETE FROM payout_emails WHERE idempotency_key LIKE 'weekly:%'");
const mineW = ids.map((i) => `w-${i}`); await q("DELETE FROM responses WHERE wave_id = ANY($1)", [mineW]); await q("DELETE FROM respondents WHERE wave_id = ANY($1)", [mineW]); await q("DELETE FROM wave_campuses WHERE wave_id = ANY($1)", [mineW]); await q("DELETE FROM survey_waves WHERE id = ANY($1)", [mineW]); await q("DELETE FROM churches WHERE id = ANY($1)", [ids]); await q("DELETE FROM admin_users WHERE id = ANY($1)", [people]);
console.log(`\nweekly-report-qa: ${passed} checks passed`); process.exit(0);
