// Admin "Delete account" for never-purchased churches. Local jj_preview database ONLY. Run:
//   MAILER_TEST_OUTBOX=1 ADMIN_KEY=qa-admin-key ADMIN_USERNAME=admin DATABASE_URL=postgres://jj:jj@localhost:5432/jj_preview npx tsx script/delete-church-qa.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";

const url = new URL(process.env.DATABASE_URL!);
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/jj_preview", "QA is restricted to the local jj_preview database");

const { ensureBootstrapped, pool, storage } = await import("../server/storage");
const { registerRoutes } = await import("../server/routes");
const { createAdminSession } = await import("../server/auth");
await ensureBootstrapped();
await (await import("../server/adminAccounts")).ensureAdminTables();
const app = express();
app.use(express.json());
const server = createServer(app);
await registerRoutes(server, app);
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await fetch(base + path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) as any };
};
let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => { await fn(); passed++; console.log("  ✓", name); };
const exists = async (id: string) => (await pool.query(`SELECT 1 FROM churches WHERE id = $1`, [id])).rowCount === 1;

const tag = randomUUID().slice(0, 6);
const signup = async (label: string) => {
  const r = await call("POST", "/api/churches/signup", { name: `${label} ${tag} Fellowship`, primaryContactName: "Pat Example", primaryContactEmail: `${label.toLowerCase()}-${tag}@example.test`, password: "qa-pass-1234", confirmDifferentChurch: true });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { id: r.json.church.id as string, token: r.json.token as string };
};
const owner = createAdminSession();
const adminId = randomUUID();
await pool.query(`INSERT INTO admin_users (id, email, name, role) VALUES ($1, $2, 'QA Facilitator', 'admin')`, [adminId, `fac-${tag}@example.test`]);
const facilitator = createAdminSession({ id: adminId, sessionVersion: 0 });

const empty = await signup("Empty");
const unpaid = await signup("Unpaid");
await storage.createWave(unpaid.id, { label: "Unpaid Survey", minSampleSize: 150, sizeTier: "upto_200" } as any, 49900, "cad");
await call("POST", "/api/churches/team", { name: "Team Person", email: `team-${tag}@example.test` }, unpaid.token);
const paid = await signup("Paid");
const pw = await storage.createWave(paid.id, { label: "Paid Survey", minSampleSize: 150, sizeTier: "upto_200" } as any, 49900, "cad");
await pool.query(`UPDATE survey_waves SET payment_status = 'paid', paid_at = now()::text WHERE id = $1`, [pw.id]);
const comp = await signup("Comp");
const cw = await storage.createWave(comp.id, { label: "Comp Survey", minSampleSize: 150, sizeTier: "upto_200" } as any, 0, "cad");
await pool.query(`UPDATE survey_waves SET pricing_source = 'admin_custom', payment_method = 'complimentary' WHERE id = $1`, [cw.id]);

await test("eligibility: empty and unpaid accounts are deletable; paid and admin-entered are not", async () => {
  for (const c of [empty, unpaid]) {
    const r = await call("GET", `/api/admin/churches/${c.id}/deletable`, undefined, owner);
    assert.equal(r.status, 200); assert.equal(r.json.deletable, true, JSON.stringify(r.json)); assert.equal(r.json.canDelete, true);
  }
  const p = await call("GET", `/api/admin/churches/${paid.id}/deletable`, undefined, owner);
  assert.equal(p.json.deletable, false); assert.ok(p.json.reasons.includes("has purchased a survey"));
  const k = await call("GET", `/api/admin/churches/${comp.id}/deletable`, undefined, owner);
  assert.equal(k.json.deletable, false); assert.ok(k.json.reasons.includes("has a survey set up by an administrator"));
});

await test("non-owner admins and signed-out callers cannot delete", async () => {
  assert.equal((await call("DELETE", `/api/admin/churches/${empty.id}`, undefined, facilitator)).status, 403);
  assert.equal((await call("DELETE", `/api/admin/churches/${empty.id}`)).status, 401);
  assert.equal((await call("GET", `/api/admin/churches/${empty.id}/deletable`, undefined, facilitator)).json.canDelete, false);
  assert.ok(await exists(empty.id));
});

await test("paid and admin-entered accounts are refused with 409 and nothing is removed", async () => {
  const p = await call("DELETE", `/api/admin/churches/${paid.id}`, undefined, owner);
  assert.equal(p.status, 409); assert.match(p.json.message, /purchased a survey/);
  assert.equal((await call("DELETE", `/api/admin/churches/${comp.id}`, undefined, owner)).status, 409);
  assert.ok(await exists(paid.id)); assert.ok(await exists(comp.id));
});

await test("an empty account is deleted, logged, and its sign-in stops working", async () => {
  assert.equal((await call("GET", "/api/churches/me", undefined, empty.token)).status, 200);
  const r = await call("DELETE", `/api/admin/churches/${empty.id}`, undefined, owner);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(!(await exists(empty.id)));
  assert.equal((await call("GET", "/api/churches/me", undefined, empty.token)).status, 401);
  const log = await pool.query(`SELECT 1 FROM admin_activity WHERE action = 'Deleted church account' AND detail LIKE $1`, [`Empty ${tag}%`]);
  assert.equal(log.rowCount, 1);
});

await test("an unpaid account is deleted with its unpaid survey, team members and sessions", async () => {
  const r = await call("DELETE", `/api/admin/churches/${unpaid.id}`, undefined, owner);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  for (const [sql, label] of [
    [`SELECT 1 FROM survey_waves WHERE church_id = $1`, "waves"],
    [`SELECT 1 FROM church_members WHERE church_id = $1`, "team members"],
    [`SELECT 1 FROM auth_sessions WHERE church_id = $1`, "sessions"],
    [`SELECT 1 FROM church_email_events WHERE church_id = $1`, "email events"],
  ] as const) assert.equal((await pool.query(sql, [unpaid.id])).rowCount, 0, `${label} remain`);
});

await test("a second delete or an unknown id returns 404", async () => {
  assert.equal((await call("DELETE", `/api/admin/churches/${unpaid.id}`, undefined, owner)).status, 404);
  assert.equal((await call("GET", `/api/admin/churches/${randomUUID()}/deletable`, undefined, owner)).status, 404);
});

for (const c of [paid, comp]) {
  await pool.query(`DELETE FROM survey_timeline_phases WHERE wave_id IN (SELECT id FROM survey_waves WHERE church_id = $1)`, [c.id]).catch(() => {});
  await pool.query(`DELETE FROM church_email_events WHERE church_id = $1`, [c.id]);
  await pool.query(`DELETE FROM survey_waves WHERE church_id = $1`, [c.id]);
  await pool.query(`DELETE FROM churches WHERE id = $1`, [c.id]);
}
await pool.query(`DELETE FROM admin_users WHERE id = $1`, [adminId]);
console.log(`${passed} delete-account checks passed`);
server.close(); await pool.end(); process.exit(0);
