// ---------------------------------------------------------------------------
// Church team sign-ins (November 2026).
//
// A church account has one account holder (the church row's primary contact,
// usually the person who purchased) and up to MAX_TEAM_MEMBERS invited team
// members, each with their own email and password. Everyone signs in to the
// same church account; nobody shares a password.
//
// Team members can do everything in the dashboard except manage the team and
// change the account holder's contact email. Invites and member password
// resets are one-use links; only a SHA-256 hash of each token is stored.
// A campus leader (multi-site churches) is a team member tied to one campus:
// requireChurchAuth limits them to that campus's results and the overall report.
// Every sign-in email is unique across account holders and team members.
// ---------------------------------------------------------------------------

import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { MAX_LEADERS_PER_CAMPUS } from "@shared/multiSite";
import { pool, storage } from "./storage";
import { sendEmailDetailed } from "./mailer";
import { appBaseUrl, SUPPORT_EMAIL } from "./journeyConfig";
import { MIN_PASSWORD_LENGTH, PasswordResetError } from "./passwordReset";
import type { Church } from "@shared/schema";

export const MAX_TEAM_MEMBERS = 5;
export const INVITE_TTL_DAYS = 7;
const RESET_TTL_MS = 60 * 60 * 1000;
const MAX_RESETS_PER_HOUR = 3;

export interface TeamMember {
  id: string;
  churchId: string;
  name: string;
  email: string;
  passwordHash: string | null;
  invitedAt: Date;
  invitedBy: string | null;
  joinedAt: Date | null;
  lastSignInAt: Date | null;
  /** Permanent campus id for a campus leader; null sees the whole church. */
  campusId: string | null;
}

export class TeamError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const normalizeEmail = (email: string) => email.trim().toLowerCase();
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

let tableReady: Promise<void> | null = null;
export function ensureTeamTables(): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS church_members (
        id TEXT PRIMARY KEY,
        church_id TEXT NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        invited_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        invited_by TEXT,
        joined_at TIMESTAMPTZ,
        last_sign_in_at TIMESTAMPTZ
      )`);
      await pool.query(`ALTER TABLE church_members ADD COLUMN IF NOT EXISTS campus_id TEXT`);
      await pool.query(`CREATE INDEX IF NOT EXISTS church_members_church_idx ON church_members (church_id)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS church_member_tokens (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES church_members(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS church_member_tokens_member_idx ON church_member_tokens (member_id)`);
      // Deny-by-default like the other public tables; the app connects as the table owner.
      await pool.query(`ALTER TABLE church_members ENABLE ROW LEVEL SECURITY`);
      await pool.query(`ALTER TABLE church_member_tokens ENABLE ROW LEVEL SECURITY`);
    })().catch((err) => {
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

function rowToMember(r: any): TeamMember {
  return {
    id: r.id, churchId: r.church_id, name: r.name, email: r.email, passwordHash: r.password_hash,
    invitedAt: r.invited_at, invitedBy: r.invited_by, joinedAt: r.joined_at, lastSignInAt: r.last_sign_in_at,
    campusId: r.campus_id ?? null,
  };
}

export async function getMemberByEmail(email: string): Promise<TeamMember | undefined> {
  await ensureTeamTables();
  const { rows } = await pool.query(`SELECT * FROM church_members WHERE email = $1`, [normalizeEmail(email)]);
  return rows[0] ? rowToMember(rows[0]) : undefined;
}

export async function getMemberById(id: string): Promise<TeamMember | undefined> {
  await ensureTeamTables();
  const { rows } = await pool.query(`SELECT * FROM church_members WHERE id = $1`, [id]);
  return rows[0] ? rowToMember(rows[0]) : undefined;
}

export async function listMembers(churchId: string): Promise<TeamMember[]> {
  await ensureTeamTables();
  const { rows } = await pool.query(`SELECT * FROM church_members WHERE church_id = $1 ORDER BY invited_at`, [churchId]);
  return rows.map(rowToMember);
}

/** True when the email already signs in somewhere, as an account holder or a team member. */
export async function emailInUse(email: string, exceptChurchId?: string): Promise<boolean> {
  const church = await storage.getChurchByEmail(normalizeEmail(email));
  if (church && church.id !== exceptChurchId) return true;
  return !!(await getMemberByEmail(email));
}

/** Public team shape for the dashboard and admin: never includes hashes. */
export function publicMember(m: TeamMember) {
  return {
    id: m.id, name: m.name, email: m.email,
    status: m.passwordHash ? "active" as const : "invited" as const,
    invitedAt: m.invitedAt, joinedAt: m.joinedAt, lastSignInAt: m.lastSignInAt, campusId: m.campusId,
  };
}

async function issueToken(memberId: string, purpose: "invite" | "reset", ttlMs: number): Promise<string> {
  await pool.query(`UPDATE church_member_tokens SET used_at = now() WHERE member_id = $1 AND used_at IS NULL`, [memberId]);
  const token = randomBytes(32).toString("base64url");
  await pool.query(
    `INSERT INTO church_member_tokens (id, member_id, purpose, token_hash, expires_at) VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), memberId, purpose, hashToken(token), new Date(Date.now() + ttlMs)],
  );
  return token;
}

export function signInUrl(): string {
  return `${appBaseUrl()}/#/church/login`;
}

/** Sends (or re-sends) the invite email. Invalidates any older invite link. */
export async function sendInvite(member: TeamMember, church: Church, inviterName: string): Promise<{ status: string }> {
  await ensureTeamTables();
  const token = await issueToken(member.id, "invite", INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
  await pool.query(`UPDATE church_members SET invited_at = now() WHERE id = $1`, [member.id]);
  const link = `${appBaseUrl()}/#/church/join/${token}`;
  const first = member.name.trim().split(/\s+/)[0] || "there";
  const holder = church.primaryContactName;
  const { rows: campusRows } = member.campusId ? await pool.query(`SELECT name FROM campuses WHERE id = $1`, [member.campusId]) : { rows: [] };
  const access = campusRows[0]
    ? `so you can see the results for the ${campusRows[0].name} campus, along with the overall church report, when they are ready.`
    : "so you can see the church dashboard: survey progress, preparation resources, and reports when they are ready.";
  const subject = `${inviterName} added you to ${church.name} on Jesus Journey`;
  const text = [
    `Hello ${first},`,
    "",
    `${inviterName} has added you to the ${church.name} account on the Jesus Journey Survey, ${access}`,
    "",
    "1. Open this link and choose your password (it works once and expires in 7 days):",
    link,
    "",
    `2. After that, sign in any time at ${signInUrl()} with this email address: ${member.email}`,
    "",
    "You do not need to create a new account. This invite connects you to your church's existing account, and you will have your own password.",
    "",
    `If the link has expired, ask ${holder} to resend your invite from Settings, or reply to this email.`,
    "",
    `Questions? Write to ${SUPPORT_EMAIL}.`,
    "",
    "Jesus Journey",
  ].join("\n");
  const html = `<p>Hello ${escapeHtml(first)},</p>
<p>${escapeHtml(inviterName)} has added you to the <strong>${escapeHtml(church.name)}</strong> account on the Jesus Journey Survey, ${escapeHtml(access)}</p>
<p><strong>1. Choose your password</strong></p>
<p><a href="${link}" style="display:inline-block;background:#2f6f68;color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">Choose your password</a></p>
<p style="color:#555;font-size:14px">This link works once and expires in 7 days.</p>
<p><strong>2. Sign in any time</strong> at <a href="${signInUrl()}">${escapeHtml(signInUrl().replace(/^https?:\/\//, ""))}</a> with this email address: <strong>${escapeHtml(member.email)}</strong></p>
<p>You do not need to create a new account. This invite connects you to your church's existing account, and you will have your own password.</p>
<p>If the link has expired, ask ${escapeHtml(holder)} to resend your invite from Settings, or reply to this email.</p>
<p>Questions? Write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
<p>Jesus Journey</p>`;
  const result = await sendEmailDetailed({ to: member.email, subject, html, text });
  if (result.status !== "sent") console.warn(`[team] invite email not sent (${result.status}) for member ${member.id}`);
  return { status: result.status };
}

export async function addMember(church: Church, input: { name: string; email: string; campusId?: string | null }, invitedBy: string): Promise<TeamMember> {
  await ensureTeamTables();
  const name = input.name.trim();
  const email = normalizeEmail(input.email);
  if (!name) throw new TeamError("Please enter the person's name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new TeamError("Please enter a valid email address.");
  if (email === normalizeEmail(church.primaryContactEmail)) throw new TeamError("That is the account holder's email. They already have access.");
  const existing = await listMembers(church.id);
  if (existing.some((m) => m.email === email)) throw new TeamError("That person is already on your team. Use Resend invite if they need a new link.");
  const campusId = input.campusId || null;
  if (campusId) {
    const { rows } = await pool.query(`SELECT 1 FROM campuses WHERE id = $1 AND church_id = $2`, [campusId, church.id]);
    if (!rows.length) throw new TeamError("Choose one of your church's campuses.");
    if (existing.filter((m) => m.campusId === campusId).length >= MAX_LEADERS_PER_CAMPUS) throw new TeamError(`A campus can have up to ${MAX_LEADERS_PER_CAMPUS} campus leaders. Remove one first.`);
  } else if (existing.filter((m) => !m.campusId).length >= MAX_TEAM_MEMBERS) throw new TeamError(`A church can have up to ${MAX_TEAM_MEMBERS} team members besides the account holder. Remove someone first.`);
  if (await emailInUse(email)) {
    throw new TeamError("That email already signs in to a Jesus Journey account. If it is a separate account they created by mistake, contact support@jesusjourney.life and we'll sort it out.", 409);
  }
  const id = randomUUID();
  const { rows } = await pool.query(
    `INSERT INTO church_members (id, church_id, name, email, invited_by, campus_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [id, church.id, name, email, invitedBy, campusId],
  );
  return rowToMember(rows[0]);
}

/** Removes a member and returns their id so the caller can sign them out. */
export async function removeMember(churchId: string, memberId: string): Promise<void> {
  await ensureTeamTables();
  const { rowCount } = await pool.query(`DELETE FROM church_members WHERE id = $1 AND church_id = $2`, [memberId, churchId]);
  if (!rowCount) throw new TeamError("That team member was not found.", 404);
}

/** Looks up an unused, unexpired invite without consuming it (for the join page). */
export async function checkInvite(token: string): Promise<{ member: TeamMember; church: Church } | undefined> {
  await ensureTeamTables();
  const { rows } = await pool.query(
    `SELECT m.* FROM church_member_tokens t JOIN church_members m ON m.id = t.member_id
      WHERE t.token_hash = $1 AND t.purpose = 'invite' AND t.used_at IS NULL AND t.expires_at > now()`,
    [hashToken(token || "")],
  );
  if (!rows[0]) return undefined;
  const member = rowToMember(rows[0]);
  const church = await storage.getChurchById(member.churchId);
  return church ? { member, church } : undefined;
}

/** Consumes an invite or reset token and sets the member's password. Returns the member. */
export async function completeMemberToken(token: string, newPassword: string, purpose: "invite" | "reset" | "any" = "any"): Promise<TeamMember | undefined> {
  await ensureTeamTables();
  const { rows } = await pool.query(
    `UPDATE church_member_tokens SET used_at = now()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() AND ($2 = 'any' OR purpose = $2)
       RETURNING member_id, purpose`,
    [hashToken(token || ""), purpose],
  );
  if (!rows[0]) return undefined;
  if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
    // Give the link back so a too-short password doesn't burn it.
    await pool.query(`UPDATE church_member_tokens SET used_at = NULL WHERE token_hash = $1`, [hashToken(token)]);
    throw new PasswordResetError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const passwordHash = await bcrypt.hash(newPassword, 10);
  const { rows: updated } = await pool.query(
    `UPDATE church_members SET password_hash = $1, joined_at = COALESCE(joined_at, now()) WHERE id = $2 RETURNING *`,
    [passwordHash, rows[0].member_id],
  );
  return updated[0] ? rowToMember(updated[0]) : undefined;
}

/** Forgot password for a team member. Silent when nothing should be sent. */
export async function requestMemberPasswordReset(member: TeamMember): Promise<void> {
  await ensureTeamTables();
  const church = await storage.getChurchById(member.churchId);
  if (!church) return;
  if (!member.passwordHash) {
    // Never finished joining: a fresh invite is the right email.
    await sendInvite(member, church, church.primaryContactName);
    return;
  }
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM church_member_tokens WHERE member_id = $1 AND created_at > now() - interval '1 hour'`,
    [member.id],
  );
  if ((rows[0]?.n ?? 0) >= MAX_RESETS_PER_HOUR) return;
  const token = await issueToken(member.id, "reset", RESET_TTL_MS);
  const link = `${appBaseUrl()}/#/church/reset/${token}`;
  const first = member.name.trim().split(/\s+/)[0] || "there";
  const text = [
    `Hello ${first},`,
    "",
    `We received a request to reset your password for the ${church.name} account on Jesus Journey. Your sign-in email is ${member.email}.`,
    "",
    "To choose a new password, open this link within one hour:",
    link,
    "",
    "If you did not ask to reset your password, you can ignore this email. Your current password will keep working.",
    "",
    `Questions? Write to ${SUPPORT_EMAIL}.`,
    "",
    "Jesus Journey",
  ].join("\n");
  const html = `<p>Hello ${escapeHtml(first)},</p>
<p>We received a request to reset your password for the <strong>${escapeHtml(church.name)}</strong> account on Jesus Journey. Your sign-in email is <strong>${escapeHtml(member.email)}</strong>.</p>
<p><a href="${link}" style="display:inline-block;background:#2f6f68;color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">Choose a new password</a></p>
<p>This link works once and expires in one hour.</p>
<p>If you did not ask to reset your password, you can ignore this email. Your current password will keep working.</p>
<p>Questions? Write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
<p>Jesus Journey</p>`;
  const result = await sendEmailDetailed({ to: member.email, subject: "Reset your Jesus Journey password", html, text });
  if (result.status !== "sent") console.warn(`[team] reset email not sent (${result.status}) for member ${member.id}`);
}

export async function changeMemberPassword(memberId: string, currentPassword: string, newPassword: string): Promise<void> {
  const member = await getMemberById(memberId);
  if (!member?.passwordHash) throw new PasswordResetError("Account not found.");
  if (!(await bcrypt.compare(currentPassword || "", member.passwordHash))) throw new PasswordResetError("Your current password is incorrect.");
  if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new PasswordResetError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  await pool.query(`UPDATE church_members SET password_hash = $1 WHERE id = $2`, [await bcrypt.hash(newPassword, 10), memberId]);
}

export async function recordMemberSignIn(memberId: string): Promise<void> {
  await pool.query(`UPDATE church_members SET last_sign_in_at = now() WHERE id = $1`, [memberId]).catch(() => {});
}

// ---------------------------------------------------------------------------
// Duplicate-church guard for sign-up.
// ---------------------------------------------------------------------------

/** Lowercase letters and digits only, with "the" and "church" dropped, so "Central Vineyard" matches "Central Vineyard Church". */
export function normalizeChurchName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && w !== "the" && w !== "church")
    .join("");
}

/** True when a church with the same normalized name already has an account. */
export async function similarChurchExists(name: string): Promise<boolean> {
  const target = normalizeChurchName(name);
  if (target.length < 3) return false;
  const { rows } = await pool.query(`SELECT name FROM churches`);
  return rows.some((r: any) => normalizeChurchName(r.name) === target);
}
