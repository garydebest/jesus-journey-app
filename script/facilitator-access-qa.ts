// Owner and Facilitator access QA. Local jj_preview database ONLY. Run:
//   MAILER_TEST_OUTBOX=1 ADMIN_KEY=qa-admin-key DATABASE_URL=postgres://jj:jj@localhost:5432/jj_preview npx tsx script/facilitator-access-qa.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";

const url = new URL(process.env.DATABASE_URL!);
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/jj_preview", "QA is restricted to the local jj_preview database");
assert.equal(process.env.MAILER_TEST_OUTBOX, "1", "Set MAILER_TEST_OUTBOX=1");

const { db, ensureBootstrapped, pool } = await import("../server/storage");
const { churches, surveyWaves } = await import("../shared/schema");
const { registerRoutes } = await import("../server/routes");
const { createAdminSession } = await import("../server/auth");
const { ensureAdminTables, provisionAdmin } = await import("../server/adminAccounts");
await ensureBootstrapped();
await ensureAdminTables();

const tag = randomUUID().slice(0, 6);
const ownerId = await provisionAdmin("Olive Owner", `owner-${tag}@example.test`, "owner");
const facId = await provisionAdmin("Fay Facilitator", `fac-${tag}@example.test`, "admin");
const owner = createAdminSession({ id: ownerId, sessionVersion: 0 });
const fac = createAdminSession({ id: facId, sessionVersion: 0 });
const mine = `qa-mine-${tag}`, other = `qa-other-${tag}`;
for (const [id, assigned] of [[mine, facId], [other, null]] as const) {
  await db.insert(churches).values({ id, name: `Church ${id}`, primaryContactName: "Pat", primaryContactEmail: `${id}@example.test`, communityCode: id, passwordHash: "x", assignedAdminId: assigned });
  await db.insert(surveyWaves).values({ id: `w-${id}`, churchId: id, label: "QA", status: "not_started", paymentStatus: "paid", joinCode: `J-${id}`, minSampleSize: 40, priceCents: 49900, currency: "cad", adminNote: "private pricing note" });
}

const app = express();
app.use(express.json());
const server = createServer(app);
await registerRoutes(server, app);
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const call = async (method: string, path: string, token?: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: method === "GET" || method === "HEAD" ? undefined : JSON.stringify(body ?? {}) });
  const text = await res.text();
  let json: any = {}; try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
};
let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => { await fn(); passed++; console.log("  ✓", name); };
const NOT_FOUND = "Survey not found", OWNER_ONLY = "Only the account owner can do this.";

console.log("Facilitator access QA");
await test("facilitator lists contain only assigned churches; the owner sees all", async () => {
  const f = (await call("GET", "/api/admin/churches", fac)).json.churches;
  assert.deepEqual(f.map((g: any) => g.church.id), [mine]);
  assert.deepEqual((await call("GET", "/api/admin/overview", fac)).json.waves.map((w: any) => w.wave.id), [`w-${mine}`]);
  assert.ok(!(await call("GET", "/api/admin/weekly", fac)).text.includes(other));
  const o = (await call("GET", "/api/admin/churches", owner)).json.churches.map((g: any) => g.church.id);
  assert.ok(o.includes(mine) && o.includes(other));
});
await test("prices, payment details and internal notes never reach a facilitator", async () => {
  for (const path of ["/api/admin/churches", "/api/admin/overview"]) {
    const { text } = await call("GET", path, fac);
    for (const secret of ["priceCents", "private pricing note", "paymentLink", "stripe", "49900"]) assert.ok(!text.includes(secret), `${path} contains ${secret}`);
  }
  const patched = await call("PATCH", `/api/admin/waves/w-${mine}/journey`, fac, { orientationBookedAt: "2027-01-13" });
  assert.equal(patched.status, 200, patched.text);
  assert.ok(!patched.text.includes("priceCents") && !patched.text.includes("private pricing note"));
});
// Read every registered admin route from the app, so a route added later is covered automatically.
const routes: { method: string; path: string }[] = [];
for (const layer of ((app as any).router ?? (app as any)._router).stack) {
  if (!layer.route || !String(layer.route.path).startsWith("/api/admin/")) continue;
  for (const m of Object.keys(layer.route.methods)) routes.push({ method: m.toUpperCase(), path: layer.route.path });
}
const signIn = /^\/api\/admin\/(login|forgot-password|reset-password|confirm-email|logout|me)(\/|$)/;
const lists = ["/api/admin/churches", "/api/admin/overview", "/api/admin/weekly"];
await test("no admin route lets a facilitator reach an unassigned church", async () => {
  assert.ok(routes.length > 40, `found ${routes.length} routes`);
  for (const r of routes.filter((x) => !signIn.test(x.path) && !(x.method === "GET" && lists.includes(x.path)))) {
    const id = r.path.includes("/waves/") ? `w-${other}` : other;
    const res = await call(r.method, r.path.replace(":id", id).replace(/:\w+/g, "x"), fac);
    assert.ok([403, 404].includes(res.status) && [NOT_FOUND, OWNER_ONLY, "That item is no longer on your list."].includes(res.json.message), `${r.method} ${r.path} → ${res.status} ${res.text.slice(0, 100)}`);
  }
  const { rows } = await pool.query(`SELECT count(*)::int n FROM churches WHERE id = $1`, [other]);
  assert.equal(rows[0].n, 1);
});
await test("owner-only actions stay refused on an assigned church", async () => {
  for (const [m, p] of [
    ["POST", `/api/admin/waves/w-${mine}/close`], ["POST", `/api/admin/waves/w-${mine}/mark-paid`], ["POST", `/api/admin/waves/w-${mine}/payment-link`],
    ["PATCH", `/api/admin/waves/w-${mine}/response-limit`], ["PATCH", `/api/admin/waves/w-${mine}/core-leaders`], ["PATCH", `/api/admin/churches/${mine}/facilitator`],
    ["GET", `/api/admin/churches/${mine}/team`], ["DELETE", `/api/admin/churches/${mine}`], ["POST", "/api/admin/manual-surveys"], ["GET", "/api/admin/activity"], ["GET", "/api/admin/not-a-route"],
  ]) assert.equal((await call(m, p, fac)).status, 403, `${m} ${p}`);
});
await test("odd paths can't slip past the rule", async () => {
  for (const p of [`/api/admin/waves/w-${other}/report/`, `/api/admin/waves/w-${other}/REPORT.PDF`, `/API/ADMIN/waves/w-${other}/report`, `/api/admin/waves/w-${mine}%2F..%2Fw-${other}/report`, `/api/admin//waves/w-${other}/report`]) {
    const r = await call("GET", p, fac);
    assert.ok([403, 404].includes(r.status), `${p} → ${r.status}`);
  }
  assert.ok([403, 404].includes((await call("HEAD", `/api/admin/waves/w-${other}/report.pdf`, fac)).status));
});
await test("permitted actions work on an assigned church", async () => {
  assert.equal((await call("GET", `/api/admin/waves/w-${mine}/emails`, fac)).status, 200);
  assert.equal((await call("GET", `/api/admin/waves/w-${mine}/followup`, fac)).status, 200);
  for (const p of ["report", "report.pdf", "comments-report.pdf", "comments-wordcloud.pdf", "facilitator.pdf", "survey-review.pdf"]) {
    const r = await call("GET", `/api/admin/waves/w-${mine}/${p}`, fac);
    assert.equal(r.status, 404); assert.notEqual(r.json.message, NOT_FOUND, `${p} reached its own handler (no report saved yet)`);
  }
});
await test("reassigning a church moves access straight away", async () => {
  assert.equal((await call("PATCH", `/api/admin/churches/${mine}/facilitator`, owner, { adminId: null })).status, 200);
  assert.equal((await call("GET", `/api/admin/waves/w-${mine}/emails`, fac)).status, 404);
  assert.equal((await call("PATCH", `/api/admin/churches/${other}/facilitator`, owner, { adminId: facId })).status, 200);
  assert.equal((await call("GET", `/api/admin/waves/w-${other}/emails`, fac)).status, 200);
});
await test("signed-out requests are refused everywhere", async () => {
  for (const r of routes.filter((x) => !signIn.test(x.path))) assert.equal((await call(r.method, r.path.replace(/:\w+/g, "x"))).status, 401, `${r.method} ${r.path}`);
});

await pool.query(`DELETE FROM email_events WHERE church_id = ANY($1)`, [[mine, other]]).catch(() => {});
await pool.query(`DELETE FROM survey_waves WHERE church_id = ANY($1)`, [[mine, other]]);
await pool.query(`DELETE FROM churches WHERE id = ANY($1)`, [[mine, other]]);
await pool.query(`DELETE FROM admin_users WHERE id = ANY($1)`, [[ownerId, facId]]);
console.log(`\n${passed} facilitator access checks passed.`);
server.close(); await pool.end(); process.exit(0);
