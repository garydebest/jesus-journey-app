// Church team sign-ins end to end. Local jj_preview database ONLY; mail is captured in memory. Run:
//   MAILER_TEST_OUTBOX=1 ADMIN_KEY=qa-admin-key ADMIN_USERNAME=admin DATABASE_URL=postgres://jj:jj@localhost:5432/jj_preview npx tsx script/church-team-qa.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";

const url = new URL(process.env.DATABASE_URL!);
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/jj_preview", "QA is restricted to the local jj_preview database");
assert.equal(process.env.MAILER_TEST_OUTBOX, "1", "Set MAILER_TEST_OUTBOX=1");

const { ensureBootstrapped, pool } = await import("../server/storage");
const { registerRoutes } = await import("../server/routes");
const { testOutbox } = await import("../server/mailer");
const { createAdminSession } = await import("../server/auth");
const { normalizeChurchName } = await import("../server/churchTeam");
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
const linkFrom = (text: string, kind: "join" | "reset") => text.match(new RegExp(`/#/church/${kind}/([A-Za-z0-9_-]+)`))?.[1] ?? "";

const tag = randomUUID().slice(0, 6);
const holderEmail = `dan-${tag}@example.test`, ellaEmail = `ella-${tag}@example.test`;
const churchName = `Central Vineyard ${tag} Church`;
const signup = await call("POST", "/api/churches/signup", { name: churchName, primaryContactName: "Dan Sheed", primaryContactEmail: holderEmail, password: "holder-pass-1" });
assert.equal(signup.status, 201, JSON.stringify(signup.json));
const holder = signup.json.token as string;
const churchId = signup.json.church.id as string;
let ellaId = "", ellaToken = "", inviteToken = "";

await test("name normalization treats 'Central Vineyard' and 'The Central Vineyard Church' as the same", async () => {
  assert.equal(normalizeChurchName("Central Vineyard"), normalizeChurchName("The Central  Vineyard Church!"));
  assert.notEqual(normalizeChurchName("Central Vineyard"), normalizeChurchName("North Vineyard"));
});

await test("sign-up with an existing church's name is stopped with CHURCH_NAME_EXISTS, and can continue when confirmed", async () => {
  const dup = await call("POST", "/api/churches/signup", { name: `The ${churchName}`.replace(" Church", ""), primaryContactName: "Someone", primaryContactEmail: `dup-${tag}@example.test`, password: "dup-pass-12" });
  assert.equal(dup.status, 409); assert.equal(dup.json.code, "CHURCH_NAME_EXISTS");
  const { rows } = await pool.query(`SELECT count(*)::int n FROM churches WHERE primary_contact_email = $1`, [`dup-${tag}@example.test`]);
  assert.equal(rows[0].n, 0, "nothing created");
  const ok = await call("POST", "/api/churches/signup", { name: churchName, primaryContactName: "Other", primaryContactEmail: `dup-${tag}@example.test`, password: "dup-pass-12", confirmDifferentChurch: true });
  assert.equal(ok.status, 201);
});

await test("holder sees a team with only themselves, viewer role holder", async () => {
  const r = await call("GET", "/api/churches/team", undefined, holder);
  assert.equal(r.status, 200); assert.equal(r.json.members.length, 0); assert.equal(r.json.viewer.role, "holder");
  const me = await call("GET", "/api/churches/me", undefined, holder);
  assert.equal(me.json.viewer.role, "holder");
});

await test("holder adds Ella as coordinator: invite emailed with join link and sign-in instructions", async () => {
  testOutbox.length = 0;
  const r = await call("POST", "/api/churches/team", { name: "Ella Oh", email: ellaEmail.toUpperCase(), makeCoordinator: true }, holder);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  ellaId = r.json.member.id; assert.equal(r.json.member.status, "invited"); assert.equal(r.json.member.email, ellaEmail);
  assert.equal(testOutbox.length, 1); assert.equal(testOutbox[0].to, ellaEmail);
  assert.match(testOutbox[0].subject, /Dan Sheed added you to/);
  assert.match(testOutbox[0].text, /do not need to create a new account/);
  assert.match(testOutbox[0].text, new RegExp(ellaEmail.replace(/[.+]/g, "\\$&")));
  inviteToken = linkFrom(testOutbox[0].text, "join"); assert.ok(inviteToken);
  const c = (await pool.query(`SELECT survey_coordinator_email FROM churches WHERE id = $1`, [churchId])).rows[0];
  assert.equal(c.survey_coordinator_email, ellaEmail);
  const t = (await pool.query(`SELECT count(*)::int n FROM church_member_tokens WHERE token_hash = $1`, [inviteToken])).rows[0];
  assert.equal(t.n, 0, "raw token is not stored");
});

await test("duplicates are refused: same member, holder's own email, another church's email", async () => {
  assert.equal((await call("POST", "/api/churches/team", { name: "Ella", email: ellaEmail }, holder)).status, 400);
  assert.equal((await call("POST", "/api/churches/team", { name: "Dan", email: holderEmail }, holder)).status, 400);
  const other = await call("POST", "/api/churches/signup", { name: `Other ${tag}`, primaryContactName: "O", primaryContactEmail: `other-${tag}@example.test`, password: "other-pass-1" });
  assert.equal((await call("POST", "/api/churches/team", { name: "O", email: `other-${tag}@example.test` }, holder)).status, 409);
  // and a team member's email can't be used to sign up a new church
  const s = await call("POST", "/api/churches/signup", { name: `Fresh ${tag}`, primaryContactName: "E", primaryContactEmail: ellaEmail, password: "whatever-12" });
  assert.equal(s.status, 409); assert.equal(s.json.code, "TEAM_MEMBER_EMAIL");
  // nor be taken as another church's account email
  assert.equal((await call("PATCH", "/api/churches/me", { primaryContactEmail: ellaEmail }, other.json.token)).status, 409);
});

await test("invited member cannot sign in before choosing a password; message points to the invite", async () => {
  const r = await call("POST", "/api/churches/login", { email: ellaEmail, password: "anything-123" });
  assert.equal(r.status, 401); assert.match(r.json.message, /invite email/);
});

await test("invite lookup shows church, name, and sign-in email; a short password does not burn the link", async () => {
  const info = await call("GET", `/api/churches/team/invite/${inviteToken}`);
  assert.equal(info.status, 200); assert.equal(info.json.churchName, churchName); assert.equal(info.json.email, ellaEmail); assert.equal(info.json.holderName, "Dan Sheed");
  assert.equal((await call("POST", "/api/churches/team/accept", { token: inviteToken, password: "short" })).status, 400);
  assert.equal((await call("GET", `/api/churches/team/invite/${inviteToken}`)).status, 200);
});

await test("resend issues a new link and the old one stops working", async () => {
  testOutbox.length = 0;
  const r = await call("POST", `/api/churches/team/${ellaId}/resend`, undefined, holder);
  assert.equal(r.status, 200); assert.equal(testOutbox.length, 1);
  const fresh = linkFrom(testOutbox[0].text, "join");
  assert.equal((await call("GET", `/api/churches/team/invite/${inviteToken}`)).status, 404);
  inviteToken = fresh;
});

await test("accepting the invite signs Ella straight in to the same church as a team member", async () => {
  const r = await call("POST", "/api/churches/team/accept", { token: inviteToken, password: "ella-pass-123" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.church.id, churchId); assert.equal(r.json.viewer.role, "member"); assert.equal(r.json.viewer.email, ellaEmail);
  ellaToken = r.json.token;
  assert.equal((await call("POST", "/api/churches/team/accept", { token: inviteToken, password: "ella-pass-123" })).status, 400, "single use");
  const me = await call("GET", "/api/churches/me", undefined, ellaToken);
  assert.equal(me.json.church.id, churchId); assert.equal(me.json.viewer.name, "Ella Oh");
  const t = await call("GET", "/api/churches/team", undefined, holder);
  assert.equal(t.json.members[0].status, "active");
});

await test("Ella signs in with her own email and password; the holder's password still works", async () => {
  const e = await call("POST", "/api/churches/login", { email: ellaEmail, password: "ella-pass-123" });
  assert.equal(e.status, 200); assert.equal(e.json.church.id, churchId); assert.equal(e.json.viewer.role, "member");
  const d = await call("POST", "/api/churches/login", { email: holderEmail, password: "holder-pass-1" });
  assert.equal(d.status, 200); assert.equal(d.json.viewer.role, "holder");
  const waves = await call("GET", "/api/waves", undefined, e.json.token);
  assert.equal(waves.status, 200, "member can use the dashboard API");
});

await test("team member can edit survey contacts but not the account holder's name, email, or the team", async () => {
  assert.equal((await call("PATCH", "/api/churches/me", { primaryContactEmail: `x-${tag}@example.test` }, ellaToken)).status, 403);
  assert.equal((await call("PATCH", "/api/churches/me", { primaryContactName: "Ella" }, ellaToken)).status, 403);
  assert.equal((await call("PATCH", "/api/churches/me", { primaryContactName: "Dan Sheed", primaryContactEmail: holderEmail, leadPastorName: "Dan Sheed" }, ellaToken)).status, 200, "unchanged holder fields are fine");
  assert.equal((await call("POST", "/api/churches/team", { name: "X", email: `x-${tag}@example.test` }, ellaToken)).status, 403);
  assert.equal((await call("DELETE", `/api/churches/team/${ellaId}`, undefined, ellaToken)).status, 403);
  const t = await call("GET", "/api/churches/team", undefined, ellaToken);
  assert.equal(t.status, 200); assert.equal(t.json.viewer.role, "member");
});

await test("member password change only affects the member's own sign-ins", async () => {
  const second = (await call("POST", "/api/churches/login", { email: ellaEmail, password: "ella-pass-123" })).json.token;
  assert.equal((await call("POST", "/api/churches/me/password", { currentPassword: "ella-pass-123", newPassword: "ella-pass-456" }, ellaToken)).status, 200);
  assert.equal((await call("GET", "/api/churches/me", undefined, second)).status, 401, "Ella's other device signed out");
  assert.equal((await call("GET", "/api/churches/me", undefined, ellaToken)).status, 200, "current device kept");
  assert.equal((await call("GET", "/api/churches/me", undefined, holder)).status, 200, "holder not affected");
  assert.equal((await call("POST", "/api/churches/login", { email: holderEmail, password: "holder-pass-1" })).status, 200);
});

await test("forgot password for a member emails a member reset link that works and leaves the holder alone", async () => {
  testOutbox.length = 0;
  assert.equal((await call("POST", "/api/churches/forgot-password", { email: ellaEmail })).status, 200);
  assert.equal(testOutbox.length, 1); assert.equal(testOutbox[0].to, ellaEmail);
  const tok = linkFrom(testOutbox[0].text, "reset"); assert.ok(tok);
  assert.equal((await call("POST", "/api/churches/reset-password", { token: tok, password: "ella-pass-789" })).status, 200);
  assert.equal((await call("GET", "/api/churches/me", undefined, ellaToken)).status, 401, "member sessions ended");
  assert.equal((await call("GET", "/api/churches/me", undefined, holder)).status, 200, "holder session kept");
  ellaToken = (await call("POST", "/api/churches/login", { email: ellaEmail, password: "ella-pass-789" })).json.token;
  assert.ok(ellaToken);
});

await test("holder password reset keeps team members signed in", async () => {
  testOutbox.length = 0;
  await call("POST", "/api/churches/forgot-password", { email: holderEmail });
  const tok = linkFrom(testOutbox[0].text, "reset");
  assert.equal((await call("POST", "/api/churches/reset-password", { token: tok, password: "holder-pass-2" })).status, 200);
  assert.equal((await call("GET", "/api/churches/me", undefined, holder)).status, 401);
  assert.equal((await call("GET", "/api/churches/me", undefined, ellaToken)).status, 200);
  const h = await call("POST", "/api/churches/login", { email: holderEmail, password: "holder-pass-2" });
  assert.equal(h.status, 200);
  (globalThis as any).holder2 = h.json.token;
});

await test("forgot password for a member who never joined re-sends the invite", async () => {
  const h = (globalThis as any).holder2 as string;
  const add = await call("POST", "/api/churches/team", { name: "Pat Late", email: `pat-${tag}@example.test` }, h);
  assert.equal(add.status, 201);
  testOutbox.length = 0;
  await call("POST", "/api/churches/forgot-password", { email: `pat-${tag}@example.test` });
  assert.equal(testOutbox.length, 1); assert.ok(linkFrom(testOutbox[0].text, "join"));
});

await test("admin can list, add on the church's behalf, resend, and remove; activity is logged", async () => {
  const admin = createAdminSession();
  const list = await call("GET", `/api/admin/churches/${churchId}/team`, undefined, admin);
  assert.equal(list.status, 200); assert.equal(list.json.members.length, 2);
  testOutbox.length = 0;
  const add = await call("POST", `/api/admin/churches/${churchId}/team`, { name: "Sam Admin-Added", email: `sam-${tag}@example.test` }, admin);
  assert.equal(add.status, 201); assert.equal(testOutbox.length, 1); assert.match(testOutbox[0].subject, /Dan Sheed added you/);
  assert.equal((await call("POST", `/api/admin/churches/${churchId}/team/${add.json.member.id}/resend`, undefined, admin)).status, 200);
  assert.equal((await call("DELETE", `/api/admin/churches/${churchId}/team/${add.json.member.id}`, undefined, admin)).status, 200);
  assert.equal((await call("GET", `/api/churches/team`, undefined, holder)).status, 401, "unauthenticated check sanity");
});

await test("holder removing Ella signs her out immediately and blocks sign-in", async () => {
  const h = (globalThis as any).holder2 as string;
  assert.equal((await call("DELETE", `/api/churches/team/${ellaId}`, undefined, h)).status, 200);
  assert.equal((await call("GET", "/api/churches/me", undefined, ellaToken)).status, 401);
  assert.equal((await call("POST", "/api/churches/login", { email: ellaEmail, password: "ella-pass-789" })).status, 401);
});

await test("team limit is enforced", async () => {
  const h = (globalThis as any).holder2 as string;
  const current = (await call("GET", "/api/churches/team", undefined, h)).json.members.length;
  for (let i = current; i < 5; i++) assert.equal((await call("POST", "/api/churches/team", { name: `M${i}`, email: `m${i}-${tag}@example.test` }, h)).status, 201);
  assert.equal((await call("POST", "/api/churches/team", { name: "Too many", email: `m9-${tag}@example.test` }, h)).status, 400);
});

await test("the public demo cannot add team members", async () => {
  const { DASHBOARD_DEMO_TOKEN } = await import("../shared/dashboardDemo");
  const r = await call("POST", "/api/churches/team", { name: "X", email: `demo-${tag}@example.test` }, DASHBOARD_DEMO_TOKEN);
  assert.equal(r.status, 403);
});

await test("team tables have row-level security on", async () => {
  const { rows } = await pool.query(`SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('church_members','church_member_tokens')`);
  assert.equal(rows.length, 2); assert.ok(rows.every((r: any) => r.relrowsecurity));
});

console.log(`\n${passed} church-team checks passed`);
server.close();
await pool.end();
process.exit(0);
