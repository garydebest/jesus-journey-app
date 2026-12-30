import { randomBytes } from "node:crypto";
import { limits, clientAddress, accountKey, rejectIfLimited, safeEqual } from "./rate-limit";
import { verifyCalendlySignature, handleCalendlyEvent } from "./calendly";
import type { Express, Request } from "express";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import { storage, OrientationRequiredError, ORIENTATION_REQUIRED_MESSAGE } from "./storage";
import { bookingConfig } from "./journeyConfig";
import { onWavePaid, onOrientationCompleted, onSurveyActivated, onReportsReady, onDebriefBooked, onDebriefCompleted, onGrowthPlanInterest, runJourneySweep, adminResend, RESENDABLE } from "./journey";
import { EMAIL_TYPE_LABELS, type ClientEmailType } from "./journeyTemplates";
import { adminManualSurveySchema, insertChurchSchema, insertWaveSchema, updateChurchContactSchema, ITEM_CODES, requiredResponsesForClose, CORE_LEADERS_MINIMUM } from "@shared/schema";
import { TIMELINE_PHASES, computeTimelineDates, defaultClosesAt } from "@shared/timeline";
import { buildTimelineIcs } from "./ics";
import { closeSurvey, saveChurchResponse, SurveyCloseError } from "./closeSurvey";
import { fetchReportPdf } from "./reportStorage";
import { renderDebriefingPdfBuffer } from "./debriefingPdf";
import { SURVEY_REVIEW_FILENAME, FACILITATOR_FILENAME, LEADERS_REVIEW_FILENAME, LEADERS_FACILITATOR_FILENAME, generateLeadersReviewPdfs } from "./surveyReviewPdf";
import { projectReportForDisplay } from "@shared/debriefing/reportProjection";
import { projectChurchPdf } from "./churchPdfProjection";
import {
  createSession,
  destroySession,
  requireChurchAuth,
  restrictPublicDashboardDemo,
  requireAdminAuth,
  getAdminPassword,
  getAdminUsername,
  destroySessionsForChurch,
  destroySessionsForPerson,
  createAdminSession,
  destroyAdminSession,
  requireAdminOwner,
  type AdminRequest,
  type AuthedRequest,
} from "./auth";
import { CAMPUS_FEES, MOVEMENT_FEES } from "./pricing";
import { campusEditSchema, campusListSchema } from "@shared/multiSite";
import * as multiSite from "./multiSite";
import { canAccessChurch, facilitatorWave, isOwner, limitFacilitators } from "./facilitatorAccess";
import * as movements from "./movements";
import { registerAdminMovementRoutes, registerMovementRoutes } from "./movementRoutes";
import * as payouts from "./payouts";
import { recordTrainingPayment } from "./movementTraining";
import * as weekly from "./weeklyReport";
import { registerAdminPayoutRoutes, registerPayoutRoutes } from "./payoutRoutes";
import { MOVEMENT_CODE_MESSAGE, isMovementCode } from "@shared/movements";
import * as adminAccounts from "./adminAccounts";
import * as team from "./churchTeam";
import { deleteChurchNow, protectionReasons, recordChurchSignIn, runUnusedAccountSweep, scheduledDeletionDate, sendSignupEmails } from "./unusedAccounts";
import { z } from "zod";
import { requestPasswordReset, completePasswordReset, changePassword, createAccountSetupLink, PasswordResetError } from "./passwordReset";
import { PRICING_TIERS, RESPONSE_LIMIT_MESSAGE, priceCentsForTier, publicPricingList, responseLimitForTier, responseLimitForWave, tierForAdults } from "./pricing";
import { createCheckoutSession, retrieveCheckoutSession, verifyStripeWebhookSignature, isStripeConfigured, sessionHasAutomaticTax, sessionMatchesWavePrice } from "./stripe";
import { REGION_CURRENCY, regionForRequest } from "./currency";
import { createCustomCheckout, formatPrice, isAdminCustomStripeWave, newPaymentLinkToken, openCustomCheckout, paymentLinkUrl, sendManualSurveyEmail } from "./manualSurvey";
import { runReminderSweep } from "./reminders";
import { acceptsResponses, calendarDate, emptySurveyPlan, isDemoChurch, surveyPlanSchema } from "@shared/surveyAccess";
import { isParticipantDemoCode, PARTICIPANT_DEMO_META } from "@shared/participantDemo";
import { DASHBOARD_DEMO_WAVE_ID } from "@shared/dashboardDemo";
import { submitResponseSchema } from "@shared/submission";
import { getWordcloudPdf } from "./wordcloud";
import * as followups from "./debriefFollowup";
import { ethnicityPresetForCountry, encodeEthnicity } from "@shared/demographicPolicy";
import { projectDemographicSummary } from "@shared/demographicProjection";

function safeSnapshot<T extends { summaryJson: string } | undefined>(snapshot: T) {
  return snapshot ? { ...snapshot, summaryJson: JSON.stringify(projectDemographicSummary(JSON.parse(snapshot.summaryJson))) } : snapshot;
}

function sanitizeChurch(church: { passwordHash?: string; [k: string]: any }): Record<string, any> {
  const { passwordHash, surveyPlanJson, ...rest } = church;
  return { ...rest, isDemo: isDemoChurch(church.id) };
}

function sanitizeWave(wave: any) {
  if (!wave) return wave;
  // The payment-link token and internal pricing note are admin-only.
  const { paymentLinkToken: _token, adminNote: _note, responseLimitOverride: _override, leaderJoinCode: _leader, ...rest } = wave;
  return {
    ...rest,
    // A multi-site survey is joined with its campus codes, never its own.
    joinCode: wave.paymentStatus === "paid" && !wave.multiSite ? wave.joinCode : null,
    // The church sees its leader code only while the Core Leaders round is on.
    leaderJoinCode: wave.paymentStatus === "paid" && wave.coreLeadersEnabled ? wave.leaderJoinCode ?? null : null,
    responseLimit: responseLimitForWave(wave),
  };
}

/** What a campus leader sees of the church's survey: no prices, payment details or codes. */
function campusLeaderWave(wave: any) {
  const pick = ["id", "label", "status", "paymentStatus", "minSampleSize", "opensAt", "closesAt", "closedAt", "createdAt", "multiSite"];
  return { ...Object.fromEntries(pick.map((k) => [k, wave[k]])), joinCode: null };
}

/** Admin view of a wave: adds the internal note and the stable payment link. */
function adminWave(wave: any) {
  if (!wave) return wave;
  return {
    ...sanitizeWave(wave),
    adminNote: wave.adminNote ?? null,
    paymentLinkUrl: wave.paymentStatus === "unpaid" ? paymentLinkUrl(wave) : null,
    responseLimitOverride: wave.responseLimitOverride ?? null,
    planResponseLimit: responseLimitForTier(wave.sizeTier),
    coreLeadersEnabled: wave.coreLeadersEnabled === true,
    leaderJoinCode: wave.leaderJoinCode ?? null,
  };
}

const leaderReviewsInProgress = new Set<string>();

/** Admin-only Core Leaders status for one survey. */
async function coreLeadersStatus(wave: { id: string; status: string; coreLeadersEnabled?: boolean | null }) {
  const review = await storage.getLeaderReviewByWave(wave.id);
  // Raw responses are gone once a survey closes, so the count then comes from the saved review.
  const leaderResponseCount = wave.status === "closed" ? review?.respondentCount ?? 0 : await storage.countLeaderResponsesByWave(wave.id);
  return {
    leaderResponseCount,
    leaderMinimum: CORE_LEADERS_MINIMUM,
    leaderReview: review ? { respondentCount: review.respondentCount, generatedAt: review.generatedAt } : null,
  };
}

/** Campuses a signed-in person may see: their own for a campus leader, otherwise all of them. */
async function campusesFor(req: AuthedRequest, wave: { id: string; multiSite?: boolean | null; paymentStatus?: string | null }) {
  if (!wave.multiSite) return undefined;
  return (await multiSite.listWaveCampuses(wave.id)).filter((c) => !req.campusId || c.campusId === req.campusId).map((c) => multiSite.publicCampus(c, wave));
}

/** Who is signed in: the account holder or one team member. */
function holderViewer(church: { primaryContactName: string; primaryContactEmail: string }) {
  return { role: "holder" as const, name: church.primaryContactName, email: church.primaryContactEmail };
}
function memberViewer(member: { id: string; name: string; email: string; campusId?: string | null }) {
  return { role: "member" as const, id: member.id, name: member.name, email: member.email, campusId: member.campusId ?? null };
}
async function viewerFor(req: AuthedRequest, church: { primaryContactName: string; primaryContactEmail: string }) {
  if (!req.memberId) return holderViewer(church);
  const member = await team.getMemberById(req.memberId);
  return member ? memberViewer(member) : holderViewer(church);
}

export async function registerRoutes(httpServer: Server, app: Express) {
  app.use("/api", restrictPublicDashboardDemo);
  // The shared demo account is read-only on the server. Its interactive
  // planning and progress examples are simulated in the browser.
  app.use(["/api/waves", "/api/churches/me", "/api/churches/plan"], (req: AuthedRequest, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    void requireChurchAuth(req, res, () => {
      if (isDemoChurch(req.churchId!)) return res.status(403).json({ message: "The Grace demo is read-only. Your practice changes are not saved to the shared account." });
      next();
    });
  });

  registerMovementRoutes(app);
  registerPayoutRoutes(app);

  // -------------------------------------------------------------------
  // Church self-serve auth
  // -------------------------------------------------------------------
  app.post("/api/churches/signup", async (req, res) => {
    const signupIp = clientAddress(req);
    if (rejectIfLimited(res, [[limits.signupPerAddress, signupIp]])) return;
    limits.signupPerAddress.hit(signupIp);
    const parsed = insertChurchSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid signup data", errors: parsed.error.flatten() });
    }
    const { password } = req.body as { password?: string };
    if (!password || password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }
    const existing = await storage.getChurchByEmail(parsed.data.primaryContactEmail);
    if (existing) {
      return res.status(409).json({ message: "An account with this email already exists. Please sign in instead, or use Forgot password." });
    }
    if (await team.getMemberByEmail(parsed.data.primaryContactEmail)) {
      return res.status(409).json({ message: "This email is already on a church team. Please sign in instead. If you haven't chosen a password yet, use the link in your invite email, or Forgot password to get a new one.", code: "TEAM_MEMBER_EMAIL" });
    }
    // A church with the same name already has an account: most likely a
    // colleague who should be invited, not a second account. The person can
    // still continue if it really is a different church.
    if ((req.body as { confirmDifferentChurch?: boolean }).confirmDifferentChurch !== true && await team.similarChurchExists(parsed.data.name)) {
      return res.status(409).json({ message: "A church with this name already has a Jesus Journey account.", code: "CHURCH_NAME_EXISTS" });
    }
    // Check the movement code before creating anything, so a typing mistake can be fixed on the form.
    const movementCode = String((req.body as { movementCode?: string }).movementCode ?? "").trim();
    let movement: movements.Movement | null = null;
    try {
      if (movementCode) movement = await movements.movementForCode(movementCode);
    } catch (err) {
      if (err instanceof movements.MovementError) return res.status(err.status).json({ message: err.message, code: err.code });
      throw err;
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const church = await storage.createChurch(parsed.data, passwordHash);
    if (movement) await movements.connectNewChurch(movement, church);
    const token = createSession(church.id);
    res.status(201).json({ token, church: sanitizeChurch(church) });
    void sendSignupEmails(church);
  });

  app.post("/api/churches/login", async (req, res) => {
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }
    const ip = clientAddress(req);
    const acct = accountKey(email);
    if (rejectIfLimited(res, [[limits.loginPerAccount, acct], [limits.loginPerAddress, ip]])) return;
    const fail = () => {
      limits.loginPerAccount.hit(acct);
      limits.loginPerAddress.hit(ip);
      return res.status(401).json({ message: "That email and password don't match. If you were invited to a church team and haven't chosen a password yet, use the link in your invite email first." });
    };
    const church = await storage.getChurchByEmail(email);
    if (church) {
      const ok = await bcrypt.compare(password, church.passwordHash);
      if (!ok) return fail();
      limits.loginPerAccount.clear(acct);
      const token = createSession(church.id);
      await recordChurchSignIn(church.id);
      return res.json({ token, church: sanitizeChurch(church), viewer: holderViewer(church) });
    }
    // Team members sign in to their church's account with their own password.
    const member = await team.getMemberByEmail(email);
    if (!member?.passwordHash) return fail();
    if (!(await bcrypt.compare(password, member.passwordHash))) return fail();
    const memberChurch = await storage.getChurchById(member.churchId);
    if (!memberChurch) return fail();
    limits.loginPerAccount.clear(acct);
    const token = createSession(memberChurch.id, member.id);
    await recordChurchSignIn(memberChurch.id);
    await team.recordMemberSignIn(member.id);
    res.json({ token, church: sanitizeChurch(memberChurch), viewer: memberViewer(member) });
  });

  // Forgot password: always the same response, whether or not the email has an account.
  app.post("/api/churches/forgot-password", async (req, res) => {
    const { email } = req.body as { email?: string };
    const generic = { ok: true, message: "If that email belongs to an account holder or team member, we've sent a link to choose a new password. Check your inbox (and spam folder) in the next few minutes." };
    if (!email || typeof email !== "string" || !email.includes("@")) {
      return res.status(400).json({ message: "Please enter the email address you sign in with." });
    }
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetRequestPerAddress, ip]])) return;
    limits.resetRequestPerAddress.hit(ip);
    const acct = accountKey(email);
    if (limits.resetRequestPerEmail.blockedFor(acct) > 0) return res.json(generic); // same reply; no extra email
    limits.resetRequestPerEmail.hit(acct);
    try {
      const member = await team.getMemberByEmail(email);
      if (member) await team.requestMemberPasswordReset(member);
      else await requestPasswordReset(email);
    } catch (err: any) {
      console.error("[password-reset] request failed:", err?.message ?? err);
    }
    res.json(generic);
  });

  app.post("/api/churches/reset-password", async (req, res) => {
    const { token, password } = req.body as { token?: string; password?: string };
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    limits.resetCompletePerAddress.hit(ip);
    try {
      // Team-member links first; an unknown token falls through to the account holder's.
      const member = await team.completeMemberToken(String(token ?? ""), String(password ?? ""));
      if (member) {
        await destroySessionsForPerson(member.churchId, member.id).catch((err) => console.error("[auth] sign-out of other sessions failed:", err?.message ?? err));
        return res.json({ ok: true });
      }
      const churchId = await completePasswordReset(String(token ?? ""), String(password ?? ""));
      await destroySessionsForPerson(churchId, null).catch((err) => console.error("[auth] sign-out of other sessions failed:", err?.message ?? err));
      res.json({ ok: true });
    } catch (err: any) {
      if (err instanceof PasswordResetError) return res.status(400).json({ message: err.message });
      console.error("[password-reset] reset failed:", err?.message ?? err);
      res.status(500).json({ message: "We couldn't reset your password. Please try again." });
    }
  });

  app.post("/api/churches/me/password", requireChurchAuth, async (req: AuthedRequest, res) => {
    const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };
    try {
      if (req.memberId) await team.changeMemberPassword(req.memberId, String(currentPassword ?? ""), String(newPassword ?? ""));
      else await changePassword(req.churchId!, String(currentPassword ?? ""), String(newPassword ?? ""));
      const header = req.headers.authorization;
      await destroySessionsForPerson(req.churchId!, req.memberId ?? null, header?.startsWith("Bearer ") ? header.slice(7) : undefined).catch((err) => console.error("[auth] sign-out of other sessions failed:", err?.message ?? err));
      res.json({ ok: true });
    } catch (err: any) {
      if (err instanceof PasswordResetError) return res.status(400).json({ message: err.message });
      console.error("[password-change] failed:", err?.message ?? err);
      res.status(500).json({ message: "We couldn't change your password. Please try again." });
    }
  });

  app.post("/api/churches/logout", async (req: AuthedRequest, res) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (token) await destroySession(token).catch((err) => console.error("[auth] sign-out failed:", err?.message ?? err));
    res.json({ ok: true });
  });

  app.get("/api/churches/me", requireChurchAuth, async (req: AuthedRequest, res) => {
    const church = await storage.getChurchById(req.churchId!);
    if (!church) return res.status(404).json({ message: "Church not found" });
    await recordChurchSignIn(church.id);
    res.json({ church: sanitizeChurch(church), viewer: await viewerFor(req, church) });
  });

  app.patch("/api/churches/me", requireChurchAuth, async (req: AuthedRequest, res) => {
    const parsed = updateChurchContactSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid contact info", errors: parsed.error.flatten() });
    }
    if (req.memberId) {
      // The account holder's name and sign-in email are theirs to change.
      const current = await storage.getChurchById(req.churchId!);
      const changesHolder = (parsed.data.primaryContactEmail !== undefined && parsed.data.primaryContactEmail.toLowerCase() !== current?.primaryContactEmail.toLowerCase())
        || (parsed.data.primaryContactName !== undefined && parsed.data.primaryContactName !== current?.primaryContactName);
      if (changesHolder) return res.status(403).json({ message: "Only the account holder can change the account holder's name or sign-in email." });
    }
    if (parsed.data.primaryContactEmail) {
      const existing = await storage.getChurchByEmail(parsed.data.primaryContactEmail);
      if (existing && existing.id !== req.churchId) {
        return res.status(409).json({ message: "An account with this email already exists" });
      }
      if (await team.getMemberByEmail(parsed.data.primaryContactEmail)) {
        return res.status(409).json({ message: "That email belongs to a team member. Remove them from the team first, or use a different email." });
      }
    }
    const church = await storage.updateChurchContact(req.churchId!, parsed.data);
    if (!church) return res.status(404).json({ message: "Church not found" });
    res.json({ church: sanitizeChurch(church) });
  });

  // -------------------------------------------------------------------
  // Church team: the account holder invites people who each sign in with
  // their own email and password.
  // -------------------------------------------------------------------
  app.get("/api/churches/team", requireChurchAuth, async (req: AuthedRequest, res) => {
    const church = await storage.getChurchById(req.churchId!);
    if (!church) return res.status(404).json({ message: "Church not found" });
    if (isDemoChurch(church.id)) return res.json({ holder: { name: church.primaryContactName, email: church.primaryContactEmail }, members: [], maxMembers: team.MAX_TEAM_MEMBERS, viewer: holderViewer(church) });
    const members = await team.listMembers(church.id);
    res.json({
      holder: { name: church.primaryContactName, email: church.primaryContactEmail, lastSignInAt: church.lastSignInAt },
      members: members.map(team.publicMember),
      maxMembers: team.MAX_TEAM_MEMBERS,
      campuses: await storage.listCampuses(church.id),
      viewer: await viewerFor(req, church),
    });
  });

  const requireAccountHolder = (req: AuthedRequest, res: any, next: any) => {
    if (req.memberId) return res.status(403).json({ message: "Only the account holder can add or remove team members." });
    next();
  };

  app.post("/api/churches/team", requireChurchAuth, requireAccountHolder, async (req: AuthedRequest, res) => {
    const church = await storage.getChurchById(req.churchId!);
    if (!church) return res.status(404).json({ message: "Church not found" });
    const { name, email, makeCoordinator, campusId } = req.body as { name?: string; email?: string; makeCoordinator?: boolean; campusId?: string };
    try {
      const member = await team.addMember(church, { name: String(name ?? ""), email: String(email ?? ""), campusId: typeof campusId === "string" ? campusId : null }, church.primaryContactName);
      if (makeCoordinator && !member.campusId) await storage.updateChurchContact(church.id, { surveyCoordinatorName: member.name, surveyCoordinatorEmail: member.email });
      const sent = await team.sendInvite(member, church, church.primaryContactName);
      res.status(201).json({ member: team.publicMember(member), emailStatus: sent.status });
    } catch (err: any) {
      if (err instanceof team.TeamError) return res.status(err.status).json({ message: err.message });
      console.error("[team] add failed:", err?.message ?? err);
      res.status(500).json({ message: "We couldn't add that person. Please try again." });
    }
  });

  app.post("/api/churches/team/:memberId/resend", requireChurchAuth, requireAccountHolder, async (req: AuthedRequest, res) => {
    const church = await storage.getChurchById(req.churchId!);
    const member = await team.getMemberById(String(req.params.memberId));
    if (!church || !member || member.churchId !== church.id) return res.status(404).json({ message: "That team member was not found." });
    if (member.passwordHash) return res.status(400).json({ message: `${member.name} has already joined. If they forgot their password, they can use Forgot password on the sign-in page.` });
    const sent = await team.sendInvite(member, church, church.primaryContactName);
    res.json({ ok: true, emailStatus: sent.status });
  });

  app.delete("/api/churches/team/:memberId", requireChurchAuth, requireAccountHolder, async (req: AuthedRequest, res) => {
    const memberId = String(req.params.memberId);
    try {
      await team.removeMember(req.churchId!, memberId);
      await destroySessionsForPerson(req.churchId!, memberId).catch((err) => console.error("[team] sign-out of removed member failed:", err?.message ?? err));
      res.json({ ok: true });
    } catch (err: any) {
      if (err instanceof team.TeamError) return res.status(err.status).json({ message: err.message });
      res.status(500).json({ message: "We couldn't remove that person. Please try again." });
    }
  });

  // Invite links: look up (without using) and accept (sets the password and signs in).
  app.get("/api/churches/team/invite/:token", async (req, res) => {
    const found = await team.checkInvite(String(req.params.token));
    if (!found) return res.status(404).json({ message: "This invite link has expired or has already been used." });
    res.json({ churchName: found.church.name, name: found.member.name, email: found.member.email, holderName: found.church.primaryContactName });
  });

  app.post("/api/churches/team/accept", async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    limits.resetCompletePerAddress.hit(ip);
    const { token, password } = req.body as { token?: string; password?: string };
    try {
      const member = await team.completeMemberToken(String(token ?? ""), String(password ?? ""), "invite");
      if (!member) return res.status(400).json({ message: "This invite link has expired or has already been used. If you've already chosen a password, sign in. Otherwise ask your account holder to resend the invite." });
      const church = await storage.getChurchById(member.churchId);
      if (!church) return res.status(404).json({ message: "Church not found" });
      const sessionToken = createSession(church.id, member.id);
      await recordChurchSignIn(church.id);
      await team.recordMemberSignIn(member.id);
      res.json({ token: sessionToken, church: sanitizeChurch(church), viewer: memberViewer(member) });
    } catch (err: any) {
      if (err instanceof PasswordResetError) return res.status(400).json({ message: err.message });
      console.error("[team] accept failed:", err?.message ?? err);
      res.status(500).json({ message: "We couldn't finish setting up your sign-in. Please try again." });
    }
  });

  app.get("/api/churches/plan", requireChurchAuth, async (req: AuthedRequest, res) => {
    const church = await storage.getChurchById(req.churchId!);
    if (!church) return res.status(404).json({ message: "Church not found" });
    let plan = emptySurveyPlan();
    try { plan = surveyPlanSchema.parse(JSON.parse(church.surveyPlanJson ?? "null")); } catch {}
    res.json({ plan });
  });

  app.put("/api/churches/plan", requireChurchAuth, async (req: AuthedRequest, res) => {
    const parsed = surveyPlanSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Invalid plan" });
    await storage.saveChurchPlan(req.churchId!, parsed.data);
    res.json({ plan: parsed.data });
  });

  // -------------------------------------------------------------------
  // Phase 1 booking configuration (public, non-secret). URLs come only from
  // deploy-time environment variables; null means "show the fallback".
  // -------------------------------------------------------------------
  app.get("/api/config/booking", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(bookingConfig());
  });

  // Separate paid Growth Plan: interest only in Phase 1 (no purchase flow).
  app.post("/api/churches/growth-plan-interest", requireChurchAuth, async (req: AuthedRequest, res) => {
    if (isDemoChurch(req.churchId!) || req.isPublicDemo) return res.status(403).json({ message: "The Grace demo is read-only." });
    const optIn = req.body?.optIn === true;
    const church = await storage.setGrowthPlanInterest(req.churchId!, optIn);
    if (!church) return res.status(404).json({ message: "Church not found" });
    void onGrowthPlanInterest(church.id);
    res.json({ church: sanitizeChurch(church) });
  });

  // -------------------------------------------------------------------
  // Pricing (public)
  // -------------------------------------------------------------------
  // Public: the marketing site (jesusjourney.life) reads this to show the
  // visitor's regional prices. Cloudflare sets CF-IPCountry on this request
  // from the visitor's own IP, so the cross-site fetch prices correctly.
  app.get("/api/pricing", (req, res) => {
    const origin = String(req.headers.origin ?? "");
    if (/^https:\/\/(www\.)?jesusjourney\.life$/.test(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin, CF-IPCountry");
    }
    res.setHeader("Cache-Control", "no-store");
    const region = regionForRequest(req);
    res.json({ tiers: publicPricingList(region), region, currency: REGION_CURRENCY[region], campusFees: CAMPUS_FEES[region], movementFees: MOVEMENT_FEES[region], stripeConfigured: isStripeConfigured() });
  });

  // -------------------------------------------------------------------
  // Waves (church-authenticated)
  // -------------------------------------------------------------------
  // Creates a wave in `pending_payment` state and immediately starts a
  // Stripe Checkout Session for it. Payment makes it `not_started`;
  // explicit plan confirmation activates it. Every survey
  // is a standalone one-time purchase — no subscriptions.
  app.post("/api/waves", requireChurchAuth, async (req: AuthedRequest, res) => {
    // Multi-site church: the combined adults set the price, whatever total was sent.
    const campusList = req.body?.campuses === undefined ? null : campusListSchema.safeParse(req.body.campuses);
    if (campusList && !campusList.success) return res.status(400).json({ message: campusList.error.issues[0]?.message ?? "Please check your campuses." });
    const sites = campusList?.data ?? null;
    const parsed = insertWaveSchema.safeParse(sites ? { ...req.body, minSampleSize: sites.reduce((n, c) => n + c.adults, 0) } : req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid wave data", errors: parsed.error.flatten() });
    }
    if (!isStripeConfigured()) {
      return res.status(503).json({ message: "Payments are not configured yet. Please try again shortly." });
    }
    const church = await storage.getChurchById(req.churchId!);
    if (!church) return res.status(404).json({ message: "Church not found" });

    const existingWaves = await storage.getWavesByChurch(church.id);
    if (existingWaves.some((wave) => wave.paymentStatus === "paid" && wave.status !== "closed")) {
      return res.status(409).json({ message: "You already have a purchased survey. Confirm or complete it before buying another." });
    }
    // Price is set by the church's total adults (16+), never by a client-chosen tier.
    const tier = tierForAdults(parsed.data.minSampleSize);
    const region = regionForRequest(req);
    const currency = REGION_CURRENCY[region];
    const standardCents = priceCentsForTier(tier, region);
    const campusCents = CAMPUS_FEES[region].campus * 100, campusDebriefCents = CAMPUS_FEES[region].debrief * 100;
    const debriefs = sites?.filter((c) => c.debrief).length ?? 0;
    const priceCents = standardCents + (sites?.length ?? 0) * campusCents + debriefs * campusDebriefCents;
    const wave = await storage.createWave(req.churchId!, { ...parsed.data, sizeTier: tier }, priceCents, currency);

    const origin = `${req.protocol}://${req.get("host")}`;
    try {
      if (sites) await multiSite.addCampusesToWave(wave, sites, { campusCents, debriefCents: campusDebriefCents });
      const session = await createCheckoutSession({
        amountCents: standardCents,
        currency,
        productName: `Jesus Journey Standard Plan — ${PRICING_TIERS[tier].label}`,
        productDescription: `${wave.label} for ${church.name}`,
        successUrl: `${origin}/#/dashboard?checkout=success&wave=${wave.id}`,
        cancelUrl: `${origin}/#/dashboard?checkout=cancelled&wave=${wave.id}`,
        customerEmail: church.primaryContactEmail,
        metadata: { waveId: wave.id, churchId: church.id, sizeTier: tier, pricingRegion: region },
        extraItems: sites ? [
          { name: "Campus reports", amountCents: campusCents, quantity: sites.length },
          { name: "Campus debriefs (two hours each)", amountCents: campusDebriefCents, quantity: debriefs },
        ] : undefined,
      });
      await storage.setWaveCheckoutSession(wave.id, session.id);
      res.status(201).json({ wave: sanitizeWave(wave), checkoutUrl: session.url });
    } catch (err: any) {
      // Roll back the unpaid wave so it doesn't clutter the dashboard as a
      // dead entry if Stripe couldn't be reached.
      // No tax-disabled fallback: if Stripe Tax cannot calculate, stop here.
      await storage.deleteUnpaidWave(wave.id);
      console.error("Checkout session creation failed:", err?.message ?? err);
      res.status(502).json({ message: "We couldn't start checkout or calculate tax just now. No payment was taken. Please try again in a few minutes, or contact admin@jesusjourney.life if this keeps happening." });
    }
  });

  // Lets the dashboard confirm payment status right after the Stripe
  // redirect, without waiting on the webhook round trip.
  app.get("/api/waves/:id/payment-status", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    if (wave.paymentStatus === "paid") {
      return res.json({ wave: sanitizeWave(wave) });
    }
    // Admin-entered survey at a custom price: always offer a live checkout
    // at the stored price, starting a fresh one if the last has expired.
    if (isAdminCustomStripeWave(wave)) {
      try {
        const outcome = await openCustomCheckout(wave, onWavePaid);
        if (outcome.kind === "paid") return res.json({ wave: sanitizeWave(outcome.wave) });
        return res.json({ wave: sanitizeWave(wave), checkoutUrl: outcome.kind === "open" ? outcome.url : null });
      } catch {
        return res.json({ wave: sanitizeWave(wave) });
      }
    }
    if (!wave.stripeCheckoutSessionId) {
      return res.json({ wave: sanitizeWave(wave) });
    }
    try {
      const session = await retrieveCheckoutSession(wave.stripeCheckoutSessionId);
      if (session.payment_status === "paid") {
        if (!sessionMatchesWavePrice(session, wave)) {
          console.error(`Paid session ${session.id} subtotal/currency does not match wave ${wave.id}; not activating automatically`);
          return res.json({ wave: sanitizeWave(wave) });
        }
        const updated = await storage.markWavePaid(wave.id, session.payment_intent ?? undefined);
        void onWavePaid(wave.id);
        return res.json({ wave: sanitizeWave(updated) });
      }
      // Never resume a checkout created before tax collection began.
      const resumable = session.status === "open" && sessionHasAutomaticTax(session);
      res.json({ wave: sanitizeWave(wave), checkoutUrl: resumable ? session.url : null });
    } catch {
      res.json({ wave: sanitizeWave(wave) });
    }
  });

  // Retain pending checkouts so delayed payment settlement stays recoverable.
  app.delete("/api/waves/:id/pending", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    // A Stripe session may still settle asynchronously after the visitor
    // leaves checkout. Never delete its wave while payment can arrive.
    return res.status(409).json({ message: "An unfinished checkout is kept until its payment status is resolved. It cannot activate a survey without payment." });
  });

  app.get("/api/waves", requireChurchAuth, async (req: AuthedRequest, res) => {
    if (req.isPublicDemo) {
      const wave = await storage.getWaveById(DASHBOARD_DEMO_WAVE_ID);
      if (!wave || !isDemoChurch(wave.churchId) || wave.status !== "closed") {
        return res.status(503).json({ message: "The sample dashboard is temporarily unavailable." });
      }
      const snapshot = await storage.getSnapshotByWave(wave.id);
      // Explicit public projection: no contact data, Stripe metadata, storage
      // paths, raw rows, or future demo-account surveys are exposed.
      return res.json({ waves: [{
        id: wave.id, label: wave.label, status: wave.status, paymentStatus: wave.paymentStatus,
        joinCode: "DEMO ONLY", minSampleSize: wave.minSampleSize,
        opensAt: wave.opensAt, closesAt: wave.closesAt, closedAt: wave.closedAt,
        createdAt: wave.createdAt,
        snapshot: snapshot ? {
          respondentCount: snapshot.respondentCount,
          hasReportPdf: !!snapshot.reportPdfPath,
          hasCommentsReportPdf: !!snapshot.commentsReportPdfPath,
        } : null,
      }] });
    }
    const waves = await storage.getWavesByChurch(req.churchId!);
    const withCampuses = await Promise.all(waves.map(async (w) => ({ w, campuses: await campusesFor(req, w) })));
    const withCounts = await Promise.all(
      // A campus leader sees only the surveys their campus took part in.
      withCampuses.filter(({ campuses }) => !req.campusId || campuses?.length).map(async ({ w, campuses }) => ({
        ...(req.campusId ? campusLeaderWave(w) : sanitizeWave(w)),
        campuses,
        responseCount: w.status === "closed" ? undefined : await storage.countResponsesByWave(w.id),
        snapshot: safeSnapshot(await storage.getSnapshotByWave(w.id)),
      })),
    );
    res.json({ waves: withCounts });
  });

  app.get("/api/waves/:id", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    res.json({
      wave: { ...(req.campusId ? campusLeaderWave(wave) : sanitizeWave(wave)), campuses: await campusesFor(req, wave) },
      responseCount: await storage.countResponsesByWave(wave.id),
      snapshot: safeSnapshot(await storage.getSnapshotByWave(wave.id)),
    });
  });

  app.get("/api/waves/:id/participation", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) return res.status(404).json({ message: "Wave not found" });
    if (wave.paymentStatus !== "paid") return res.status(403).json({ message: "Purchase is required." });
    if (wave.status === "closed") return res.status(409).json({ message: "See the saved report for this completed survey." });
    const breakdown = await storage.getResponseBreakdown(wave.id);
    if (!wave.multiSite) return res.json(breakdown);
    res.json({ ...breakdown, campusCounts: Object.fromEntries((await multiSite.listWaveCampuses(wave.id)).map((c) => [c.id, c.count])) });
  });

  app.post("/api/waves/:id/confirm-plan", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) return res.status(404).json({ message: "Wave not found" });
    if (wave.paymentStatus !== "paid") return res.status(403).json({ message: "Purchase this survey before confirming its start date." });
    if (wave.status === "closed") return res.status(409).json({ message: "A completed survey cannot be reopened. Purchase a new survey." });
    const parsed = surveyPlanSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Invalid plan" });
    // The adult total of a multi-site survey always follows its campuses.
    if (wave.multiSite) parsed.data.minSampleSize = (await multiSite.listWaveCampuses(wave.id)).reduce((n, c) => n + c.adults, 0);
    if (!parsed.data.opensAt || !parsed.data.closesAt) return res.status(400).json({ message: "Set both a start date and a planned closing date." });
    if (wave.status === "not_started" && !wave.orientationCompletedAt) {
      return res.status(403).json({ message: ORIENTATION_REQUIRED_MESSAGE, code: "ORIENTATION_REQUIRED" });
    }
    const paidTier = wave.sizeTier && wave.sizeTier in PRICING_TIERS ? PRICING_TIERS[wave.sizeTier as keyof typeof PRICING_TIERS] : null;
    if (paidTier?.max != null && parsed.data.minSampleSize > paidTier.max) {
      return res.status(409).json({ message: `Your adult total is above the ${paidTier.label} range you purchased. Please contact admin@jesusjourney.life to move to the right range.`, code: "ABOVE_PURCHASED_RANGE" });
    }
    if (wave.status === "not_started" && parsed.data.closesAt < new Date().toISOString().slice(0, 10)) {
      return res.status(400).json({ message: "Choose a closing date that has not already passed." });
    }
    try {
      const updated = await storage.confirmWavePlan(wave.id, req.churchId!, parsed.data);
      if (wave.status === "not_started") void onSurveyActivated(wave.id);
      res.json({ wave: sanitizeWave(updated) });
    } catch (error: any) {
      if (error instanceof OrientationRequiredError) return res.status(403).json({ message: error.message, code: error.code });
      res.status(409).json({ message: error.message });
    }
  });

  // Multi-site: change a campus's name, leader or adult total.
  app.patch("/api/waves/:id/campuses/:campusId", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId || !wave.multiSite) return res.status(404).json({ message: "Wave not found" });
    const parsed = campusEditSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Please check the campus details." });
    try {
      await multiSite.editWaveCampus(wave, String(req.params.campusId), parsed.data);
      res.json({ campuses: await campusesFor(req, wave), minSampleSize: (await storage.getWaveById(wave.id))!.minSampleSize });
    } catch (err) {
      if (err instanceof multiSite.CampusError) return res.status(err.status).json({ message: err.message });
      throw err;
    }
  });

  // Survey Action Plan (timeline) ----------------------------------------

  // Returns the full 14-phase plan with computed dates. If opensAt isn't set
  // yet, phase dates come back null and the client renders relative offsets
  // instead ("2 weeks before your start date") as a preview.
  app.get("/api/waves/:id/timeline", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    const overrides = await storage.getTimelinePhaseOverrides(wave.id);
    const overrideByKey = new Map(overrides.map((o) => [o.phaseKey, o]));
    const computed = computeTimelineDates(wave.opensAt, wave.closesAt, wave.debriefBookedAt);
    const phases = computed.map((phase) => {
      const override = overrideByKey.get(phase.key);
      return {
        ...phase,
        date: override?.overrideDate ?? phase.date,
        isAdjusted: !!override?.overrideDate,
        calculatedDate: phase.date,
      };
    });
    res.json({ wave: sanitizeWave(wave), phases });
  });

  const setWaveDatesSchema = z.object({
    opensAt: calendarDate,
    // If omitted, closesAt is auto-generated as opensAt + 2 weeks per the guide's
    // suggested schedule. Pass closesAt explicitly to override that default.
    closesAt: calendarDate.optional(),
  });

  // Sets or revises the survey's start date. Revising the start date after it
  // was already set re-shifts the ENTIRE plan (both prep/launch phases before
  // it and debrief/act phases after the end date), since every phase is
  // computed as an offset from these two anchors — there is nothing else to
  // update server-side; the client just re-fetches /timeline afterward.
  app.patch("/api/waves/:id/dates", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    if (wave.paymentStatus !== "paid") return res.status(403).json({ message: "Purchase is required to set survey dates." });
    if (wave.status === "closed") {
      return res.status(409).json({ message: "This survey is already closed; its dates can't be changed." });
    }
    const parsed = setWaveDatesSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid dates", errors: parsed.error.flatten() });
    }
    const opensAt = parsed.data.opensAt;
    const closesAt = parsed.data.closesAt ?? defaultClosesAt(opensAt);
    if (closesAt < opensAt) return res.status(400).json({ message: "Closing date cannot precede start date." });
    const updated = await storage.setWaveDates(wave.id, opensAt, closesAt);
    res.json({ wave: updated });
  });

  const extendClosesAtSchema = z.object({
    closesAt: calendarDate,
  });

  // Extends (or otherwise revises) just the end date — e.g. the 50% response
  // threshold hasn't been reached yet. This only affects phases anchored to
  // "closes" (debrief/act, which shift with it); prep/launch phases already
  // anchored to opensAt are untouched.
  app.patch("/api/waves/:id/extend-close", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    if (wave.paymentStatus !== "paid") return res.status(403).json({ message: "Purchase is required." });
    if (wave.status === "closed") {
      return res.status(409).json({ message: "This survey is already closed; its dates can't be changed." });
    }
    if (!wave.opensAt) {
      return res.status(409).json({ message: "Set a start date before extending the end date." });
    }
    const parsed = extendClosesAtSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid date", errors: parsed.error.flatten() });
    }
    if (parsed.data.closesAt < wave.opensAt) return res.status(400).json({ message: "Closing date cannot precede start date." });
    const updated = await storage.setWaveDates(wave.id, wave.opensAt, parsed.data.closesAt);
    res.json({ wave: updated });
  });

  const nudgePhaseSchema = z.object({
    // Null clears the manual override and reverts to the calculated default.
    date: calendarDate.nullable(),
  });

  // Nudges a single phase to a manually-chosen date. This marks that phase as
  // "adjusted" so a later opensAt/closesAt change won't silently overwrite it
  // (see GET /timeline: overrides always win over the calculated date).
  app.patch("/api/waves/:id/timeline/:phaseKey", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    if (wave.paymentStatus !== "paid" || wave.status === "closed") return res.status(403).json({ message: "Only a purchased, unfinished survey can be adjusted." });
    const phaseKey = String(req.params.phaseKey);
    if (["full_launch", "survey_closes"].includes(phaseKey)) return res.status(400).json({ message: "Change the plan's start or closing date instead." });
    if (!TIMELINE_PHASES.some((p) => p.key === phaseKey)) {
      return res.status(404).json({ message: "Unknown timeline phase" });
    }
    const parsed = nudgePhaseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid date", errors: parsed.error.flatten() });
    }
    const override = await storage.upsertTimelinePhaseOverride(wave.id, phaseKey, parsed.data.date);
    res.json({ override });
  });

  // Downloads the whole plan (or a single phase, with ?phase=<key>) as an
  // .ics file the church can import into Google Calendar, Apple Calendar, or
  // Outlook. Only phases with a resolved (non-null) date are included.
  app.get("/api/waves/:id/timeline.ics", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    if (wave.paymentStatus !== "paid" || !["live", "prep", "closing_soon", "closed"].includes(wave.status)) {
      return res.status(403).json({ message: "Confirm your purchased survey's action plan before adding it to your calendar." });
    }
    const overrides = await storage.getTimelinePhaseOverrides(wave.id);
    const overrideByKey = new Map(overrides.map((o) => [o.phaseKey, o]));
    const computed = computeTimelineDates(wave.opensAt, wave.closesAt, wave.debriefBookedAt).map((phase) => ({
      ...phase,
      date: overrideByKey.get(phase.key)?.overrideDate ?? phase.date,
    }));
    const onlyPhase = typeof req.query.phase === "string" ? req.query.phase : undefined;
    const selected = onlyPhase ? computed.filter((p) => p.key === onlyPhase) : computed;
    const ics = buildTimelineIcs(wave.label, selected, wave.id);
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${wave.label.replace(/[^A-Za-z0-9-]+/g, "-")}-action-plan${onlyPhase ? `-${onlyPhase}` : ""}.ics"`,
    );
    res.send(ics);
  });

  app.post("/api/waves/:id/close", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    if (wave.status === "closed") {
      return res.status(409).json({ message: "This survey wave is already closed" });
    }
    if (!acceptsResponses(wave)) return res.status(403).json({ message: "Payment and start-date confirmation are required before closing." });
    try {
      const closed = await closeSurvey(wave.id);
      void onReportsReady(wave.id); // only after verified reports were committed
      res.json(closed);
    } catch (err) {
      if (err instanceof SurveyCloseError) return res.status(err.status).json({ message: err.message, code: err.code });
      throw err;
    }
  });

  // -------------------------------------------------------------------
  // Public: join a survey by code, submit a response
  // -------------------------------------------------------------------
  app.get("/api/survey-display", (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Vary", "CF-IPCountry");
    res.json({ ethnicityPreset: ethnicityPresetForCountry(req.get("CF-IPCountry")) });
  });
  app.get("/api/join/:code", async (req, res) => {
    if (isParticipantDemoCode(req.params.code)) return res.json(PARTICIPANT_DEMO_META);
    if (isMovementCode(req.params.code)) return res.status(404).json({ message: MOVEMENT_CODE_MESSAGE, code: "MOVEMENT_CODE" });
    const resolved = await storage.resolveJoinCode(String(req.params.code));
    if (!resolved) return res.status(404).json({ message: "No survey found with that code" });
    const { wave, campus } = resolved;
    if (wave.status === "closed") {
      return res.status(410).json({ message: "This survey is now closed" });
    }
    if (!acceptsResponses(wave)) {
      return res.status(403).json({ message: "This survey has not been opened by the church yet" });
    }
    // Tell people up front if the purchased tier is already full, rather than
    // only after they have completed the survey. Saving re-checks under a lock.
    const limit = responseLimitForWave(wave);
    if (limit !== null && await storage.countResponsesByWave(wave.id) >= limit) {
      return res.status(409).json({ message: RESPONSE_LIMIT_MESSAGE, code: "RESPONSE_LIMIT_REACHED" });
    }
    const church = await storage.getChurchById(wave.churchId);
    const movementName = await movements.movementNameForSurvey(wave.id);
    res.json({
      waveId: wave.id,
      waveLabel: wave.label,
      churchName: church?.name ?? "Your church",
      ...(campus ? { campusName: campus.name } : {}),
      ...(movementName ? { movementName } : {}),
    });
  });

  app.post("/api/responses", async (req, res) => {
    // Defense in depth: even a direct or stale-client demo submission cannot
    // look up a wave or write to the database.
    if (isParticipantDemoCode(req.body?.joinCode)) {
      return res.status(403).json({ message: "The participant demo does not collect responses.", code: "PARTICIPANT_DEMO_READ_ONLY" });
    }
    const parsed = submitResponseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid response data", errors: parsed.error.flatten() });
    }
    const { joinCode, items, journeyPre, journeyPost, spiritualChange, demographics, comment } = parsed.data;
    const resolved = await storage.resolveJoinCode(joinCode);
    if (!resolved) return res.status(404).json({ message: "No survey found with that code" });
    const { wave, isCoreLeader, campus } = resolved;
    if (wave.status === "closed") return res.status(410).json({ message: "This survey is now closed" });
    if (isDemoChurch(wave.churchId)) return res.status(403).json({ message: "The demo does not collect real responses." });
    if (!acceptsResponses(wave)) {
      return res.status(403).json({ message: "This survey has not been opened by the church yet" });
    }

    const itemColumns: Record<string, number> = {};
    for (const code of ITEM_CODES) {
      const upper = code.toUpperCase();
      if (typeof items[upper] === "number") itemColumns[code] = items[upper];
    }

    try {
    await saveChurchResponse(wave.id, {
      ...itemColumns,
      journeyPre: journeyPre ?? null,
      journeyPost: journeyPost ?? null,
      spiritualChange: spiritualChange ?? null,
      gender: demographics?.gender ?? null,
      ageGroup: demographics?.age ?? null,
      relationshipStatus: demographics?.relationship ?? null,
      attendanceFrequency: demographics?.attendance ?? null,
      tenure: demographics?.tenure ?? null,
      smallGroupFrequency: demographics?.smallgroup ?? null,
      volunteerFrequency: demographics?.volunteer ?? null,
      childrenInHousehold: demographics?.children?.length ? JSON.stringify(demographics.children) : null,
      raceEthnicity: encodeEthnicity(demographics?.ethnicity),
      commentText: comment ?? null,
      isCoreLeader,
      campusId: campus?.id ?? null,
    } as any);
    } catch (err) {
      if (err instanceof SurveyCloseError) return res.status(err.status).json({ message: err.message, code: err.code });
      throw err;
    }

    res.status(201).json({ ok: true });
  });

  // -------------------------------------------------------------------
  // Church report retrieval
  // -------------------------------------------------------------------
  app.get("/api/waves/:id/report", requireChurchAuth, async (req: AuthedRequest, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave || wave.churchId !== req.churchId) {
      return res.status(404).json({ message: "Wave not found" });
    }
    const snapshot = await storage.getSnapshotByWave(wave.id);
    if (!snapshot) return res.status(404).json({ message: "Report not yet available" });
    if (req.isPublicDemo) {
      return res.json({ snapshot: { respondentCount: snapshot.respondentCount, summary: projectDemographicSummary(JSON.parse(snapshot.summaryJson)) } });
    }
    res.json({ snapshot: { ...safeSnapshot(snapshot), summary: projectDemographicSummary(JSON.parse(snapshot.summaryJson)) } });
  });

  // Church PDFs. Both kinds come from one loader so a button can never be
  // served the other report.
  const PDF_KINDS = {
    report: { filename: "Our-Journey-with-Jesus-Report.pdf", missing: "Full PDF report is not available for this wave" },
    comments: { filename: "Comments-Report.pdf", missing: "Comments report is not available for this wave" },
    // Derived from the saved Comments Report, so it exists whenever that does.
    wordcloud: { filename: "Comments-Wordcloud.pdf", missing: "Comments wordcloud is not available for this wave" },
    // Grace demo only: real churches receive their Survey Review by email when
    // the debrief is booked, so it is never served on a church dashboard.
    review: { filename: SURVEY_REVIEW_FILENAME, missing: "The Debrief Survey Review is not available for this wave" },
  } as const;
  async function churchPdfPath(wave: { id: string; churchId: string }, kind: PdfKind): Promise<string | null | undefined> {
    if (kind === "review") {
      if (!isDemoChurch(wave.churchId)) return null;
      return (await storage.getDebriefingReportByWave(wave.id))?.surveyReviewPdfPath;
    }
    const snapshot = await storage.getSnapshotByWave(wave.id);
    return kind === "report" ? snapshot?.reportPdfPath : snapshot?.commentsReportPdfPath;
  }
  type PdfKind = keyof typeof PDF_KINDS;
  /** A saved campus PDF. The church routes pass only the kinds a church may open. */
  async function loadCampusPdf(waveId: string, id: string, kind: multiSite.CampusPdfKind): Promise<Buffer | null> {
    const site = await multiSite.getWaveCampus(waveId, id);
    const path = site ? multiSite.campusPdfPath(site, kind) : null;
    if (!path) return null;
    if (kind === "wordcloud") return getWordcloudPdf(`${waveId}-campus-${id}`, path);
    const pdf = await fetchReportPdf(path);
    return pdf && kind === "report" ? projectChurchPdf(pdf) : pdf;
  }
  async function sendCampusPdf(res: any, waveId: string, id: string, kind: multiSite.CampusPdfKind, disposition: "attachment" | "inline") {
    try {
      const pdf = await loadCampusPdf(waveId, id, kind);
      if (!pdf) return res.status(404).json({ message: "This campus report is not available." });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `${disposition}; filename="Campus-${multiSite.CAMPUS_PDF_FILES[kind]}"`);
      res.setHeader("Cache-Control", "private, no-store");
      res.send(pdf);
    } catch (err) {
      console.error("Campus PDF failed for wave", waveId, err);
      res.status(500).json({ message: "This campus report could not be prepared. Please try again." });
    }
  }
  async function loadChurchPdf(waveId: string, churchId: string | undefined, kind: PdfKind): Promise<Buffer | { status: number; message: string }> {
    const wave = await storage.getWaveById(waveId);
    if (!wave || wave.churchId !== churchId) return { status: 404, message: "Wave not found" };
    const path = await churchPdfPath(wave, kind);
    if (!path) return { status: 404, message: PDF_KINDS[kind].missing };
    if (kind === "wordcloud") {
      try {
        const cloud = await getWordcloudPdf(wave.id, path);
        return cloud ?? { status: 404, message: PDF_KINDS[kind].missing };
      } catch (err) {
        console.error("Comments wordcloud failed for wave", wave.id, err);
        return { status: 500, message: "The comments wordcloud could not be prepared. Please try again." };
      }
    }
    const pdfBuffer = await fetchReportPdf(path);
    if (!pdfBuffer) return { status: 404, message: PDF_KINDS[kind].missing };
    return kind === "report" ? await projectChurchPdf(pdfBuffer) : pdfBuffer;
  }
  async function sendChurchPdf(res: any, waveId: string, churchId: string | undefined, kind: PdfKind, disposition: "attachment" | "inline") {
    const result = await loadChurchPdf(waveId, churchId, kind);
    if (!Buffer.isBuffer(result)) return res.status(result.status).json({ message: result.message });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${disposition}; filename="${PDF_KINDS[kind].filename}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(result);
  }

  app.get("/api/waves/:id/report.pdf", requireChurchAuth, async (req: AuthedRequest, res) => {
    await sendChurchPdf(res, String(req.params.id), req.churchId, "report", "attachment");
  });

  app.get("/api/waves/:id/comments-report.pdf", requireChurchAuth, async (req: AuthedRequest, res) => {
    await sendChurchPdf(res, String(req.params.id), req.churchId, "comments", "attachment");
  });

  app.get("/api/waves/:id/comments-wordcloud.pdf", requireChurchAuth, async (req: AuthedRequest, res) => {
    await sendChurchPdf(res, String(req.params.id), req.churchId, "wordcloud", "attachment");
  });

  // Short-lived view links so a PDF can open in its own browser tab (iPad/iPhone
  // Safari can't show a bearer-token download without leaving the dashboard).
  // The random token is the only credential; it expires after 10 minutes.
  const pdfLinks = new Map<string, { waveId: string; churchId: string; kind: PdfKind; expires: number; campusId?: string }>();
  const CHURCH_CAMPUS_KINDS = ["report", "comments", "wordcloud"] as const;
  for (const kind of CHURCH_CAMPUS_KINDS) {
    app.get(`/api/waves/:id/campuses/:campusId/${multiSite.CAMPUS_PDF_ROUTES[kind]}`, requireChurchAuth, async (req: AuthedRequest, res) => {
      const wave = await storage.getWaveById(String(req.params.id));
      if (!wave || wave.churchId !== req.churchId) return res.status(404).json({ message: "Wave not found" });
      await sendCampusPdf(res, wave.id, String(req.params.campusId), kind, "attachment");
    });
  }
  app.get("/api/waves/:id/campuses/:campusId/pdf-link", requireChurchAuth, async (req: AuthedRequest, res) => {
    const kind = CHURCH_CAMPUS_KINDS.find((k) => k === req.query.kind);
    if (!kind) return res.status(400).json({ message: "Unknown report type" });
    const wave = await storage.getWaveById(String(req.params.id));
    const site = wave && wave.churchId === req.churchId ? await multiSite.getWaveCampus(wave.id, String(req.params.campusId)) : undefined;
    if (!wave || !site || !multiSite.campusPdfPath(site, kind)) return res.status(404).json({ message: "This campus report is not available." });
    const now = Date.now();
    for (const [t, v] of Array.from(pdfLinks.entries())) if (v.expires < now) pdfLinks.delete(t);
    const token = randomBytes(24).toString("base64url");
    pdfLinks.set(token, { waveId: wave.id, churchId: req.churchId!, kind, campusId: site.id, expires: now + 10 * 60 * 1000 });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ url: `/api/pdf/${token}/Campus-${multiSite.CAMPUS_PDF_FILES[kind]}` });
  });
  app.get("/api/waves/:id/pdf-link", requireChurchAuth, async (req: AuthedRequest, res) => {
    const kind = String(req.query.kind ?? "") as PdfKind;
    if (!(kind in PDF_KINDS)) return res.status(400).json({ message: "Unknown report type" });
    const waveId = String(req.params.id);
    const wave = await storage.getWaveById(waveId);
    if (!wave || wave.churchId !== req.churchId) return res.status(404).json({ message: "Wave not found" });
    if (!(await churchPdfPath(wave, kind))) {
      return res.status(404).json({ message: PDF_KINDS[kind].missing });
    }
    const now = Date.now();
    for (const [t, v] of Array.from(pdfLinks.entries())) if (v.expires < now) pdfLinks.delete(t);
    const token = randomBytes(24).toString("base64url");
    pdfLinks.set(token, { waveId, churchId: req.churchId!, kind, expires: now + 10 * 60 * 1000 });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ url: `/api/pdf/${token}/${PDF_KINDS[kind].filename}` });
  });

  app.get("/api/pdf/:token/:filename", async (req, res) => {
    const link = pdfLinks.get(String(req.params.token));
    if (!link || link.expires < Date.now()) {
      return res.status(410).type("text/plain").send("This report link has expired. Return to your dashboard and open the report again.");
    }
    if (link.campusId) return sendCampusPdf(res, link.waveId, link.campusId, link.kind as multiSite.CampusPdfKind, "inline");
    await sendChurchPdf(res, link.waveId, link.churchId, link.kind, "inline");
  });

  // -------------------------------------------------------------------
  // Admin (Gary) — separate login, session, and operator view
  // -------------------------------------------------------------------
  // --- Administrator sign-in: email + password, then an authenticator code ---
  const adminAccountError = (res: any, err: any, fallback: string) => {
    if (err instanceof adminAccounts.AdminAccountError) return res.status(err.status).json({ message: err.message });
    console.error("[admin-accounts]", fallback, err?.message ?? err);
    return res.status(500).json({ message: fallback });
  };

  app.post("/api/admin/login", async (req, res) => {
    const { email, username, password } = req.body as { email?: string; username?: string; password?: string };
    const ip = clientAddress(req);
    const personal = typeof email === "string" && email.includes("@");
    // Per-account limit applies to personal email sign-ins only (the shared login keeps its per-address limit).
    const checks: Array<[typeof limits.adminPerAddress, string]> = [[limits.adminPerAddress, ip], [limits.adminGlobal, "admin"]];
    if (personal) checks.push([limits.adminPerAccount, accountKey(email)]);
    if (rejectIfLimited(res, checks)) return;
    const fail = () => {
      limits.adminPerAddress.hit(ip);
      limits.adminGlobal.hit("admin");
      if (personal) limits.adminPerAccount.hit(accountKey(email));
      console.warn("[security] failed admin sign-in");
      return res.status(401).json({ message: "Incorrect email or password" });
    };
    try {
      if (personal) {
        const step = await adminAccounts.beginAdminLogin(email!, String(password ?? ""));
        if (!step) return fail();
        limits.adminPerAddress.clear(ip);
        return res.json(step);
      }
      // Legacy shared login: only until the first owner finishes two-factor setup.
      if (!(await adminAccounts.legacyAdminLoginAllowed())) return fail();
      const usernameOk = typeof username === "string" && safeEqual(username.trim().toLowerCase(), getAdminUsername());
      const passwordOk = typeof password === "string" && password.length > 0 && safeEqual(password, getAdminPassword());
      if (!usernameOk || !passwordOk) return fail();
      limits.adminPerAddress.clear(ip);
      const token = createAdminSession();
      await adminAccounts.logAdminActivity(null, "Signed in with the shared admin login");
      res.json({ token });
    } catch (err: any) {
      adminAccountError(res, err, "Sign-in is temporarily unavailable. Please try again.");
    }
  });

  const codeStep = (fn: (challenge: string, code: string) => Promise<unknown>) => async (req: Request, res: any) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.adminCodePerAddress, ip]])) return;
    const { challenge, code } = req.body as { challenge?: string; code?: string };
    try {
      const result = await fn(String(challenge ?? ""), String(code ?? ""));
      limits.adminCodePerAddress.clear(ip);
      res.json(result);
    } catch (err: any) {
      limits.adminCodePerAddress.hit(ip);
      if (err instanceof adminAccounts.AdminAccountError) console.warn("[security] failed admin code");
      adminAccountError(res, err, "Sign-in is temporarily unavailable. Please try again.");
    }
  };
  app.post("/api/admin/login/code", codeStep(adminAccounts.completeAdminCode));
  app.post("/api/admin/login/enroll", codeStep(adminAccounts.completeAdminEnrollment));

  // Forgot password or first-time setup: same reply whether or not the email has an account.
  app.post("/api/admin/forgot-password", async (req, res) => {
    const { email } = req.body as { email?: string };
    const generic = { ok: true, message: "If that email has an administrator account, we've sent it a link. Check your inbox (and spam folder)." };
    if (!email || typeof email !== "string" || !email.includes("@")) {
      return res.status(400).json({ message: "Please enter the email address you sign in with." });
    }
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetRequestPerAddress, ip]])) return;
    limits.resetRequestPerAddress.hit(ip);
    const acct = "admin:" + accountKey(email);
    if (limits.resetRequestPerEmail.blockedFor(acct) > 0) return res.json(generic);
    limits.resetRequestPerEmail.hit(acct);
    try {
      await adminAccounts.requestAdminPasswordLink(email);
    } catch (err: any) {
      console.error("[admin-accounts] link request failed:", err?.message ?? err);
    }
    res.json(generic);
  });

  app.post("/api/admin/reset-password/check", async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    const info = await adminAccounts.describeAdminLink(String((req.body as any)?.token ?? "")).catch(() => null);
    if (!info) limits.resetCompletePerAddress.hit(ip);
    res.json(info ? { valid: true, ...info } : { valid: false });
  });

  app.post("/api/admin/reset-password", async (req, res) => {
    const { token, password } = req.body as { token?: string; password?: string };
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    limits.resetCompletePerAddress.hit(ip);
    try {
      await adminAccounts.completeAdminPasswordLink(String(token ?? ""), String(password ?? ""));
      res.json({ ok: true });
    } catch (err: any) {
      adminAccountError(res, err, "We couldn't save your password. Please try again.");
    }
  });

  app.post("/api/admin/confirm-email", async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    limits.resetCompletePerAddress.hit(ip);
    try {
      await adminAccounts.confirmAdminEmailChange(String((req.body as any)?.token ?? ""));
      res.json({ ok: true });
    } catch (err: any) {
      adminAccountError(res, err, "We couldn't confirm your email. Please try again.");
    }
  });

  app.post("/api/admin/logout", requireAdminAuth, async (req, res) => {
    const areq = req as AdminRequest;
    if (areq.adminToken) await destroyAdminSession(areq.adminToken).catch((err) => console.error("[admin-auth] sign-out failed:", err?.message ?? err));
    await adminAccounts.logAdminActivity(areq.admin, "Signed out");
    res.json({ ok: true });
  });

  // --- My account ---
  const needPersonal = (req: Request, res: any) => {
    const admin = (req as AdminRequest).admin;
    if (!admin) {
      res.status(403).json({ message: "The shared admin login has no personal account. Sign in with your own email to use this." });
      return null;
    }
    return admin;
  };

  app.get("/api/admin/me", requireAdminAuth, async (req, res) => {
    const admin = (req as AdminRequest).admin;
    if (!admin) return res.json({ legacy: true, role: "owner", name: "Shared admin login" });
    try {
      res.json(await adminAccounts.getAdminProfile(admin.id));
    } catch (err: any) {
      adminAccountError(res, err, "Couldn't load your account.");
    }
  });

  app.post("/api/admin/me/password", requireAdminAuth, async (req, res) => {
    const admin = needPersonal(req, res);
    if (!admin) return;
    const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };
    try {
      const token = await adminAccounts.changeAdminPassword(admin.id, String(currentPassword ?? ""), String(newPassword ?? ""));
      res.json({ ok: true, token });
    } catch (err: any) {
      adminAccountError(res, err, "We couldn't change your password. Please try again.");
    }
  });

  app.post("/api/admin/me/email", requireAdminAuth, async (req, res) => {
    const admin = needPersonal(req, res);
    if (!admin) return;
    const { currentPassword, newEmail } = req.body as { currentPassword?: string; newEmail?: string };
    try {
      await adminAccounts.requestAdminEmailChange(admin.id, String(currentPassword ?? ""), String(newEmail ?? ""));
      res.json({ ok: true });
    } catch (err: any) {
      adminAccountError(res, err, "We couldn't start the email change. Please try again.");
    }
  });

  app.post("/api/admin/me/recovery-codes", requireAdminAuth, async (req, res) => {
    const admin = needPersonal(req, res);
    if (!admin) return;
    try {
      res.json({ recoveryCodes: await adminAccounts.regenerateRecoveryCodes(admin.id, String((req.body as any)?.currentPassword ?? "")) });
    } catch (err: any) {
      adminAccountError(res, err, "We couldn't create new recovery codes. Please try again.");
    }
  });

  // --- Team and activity (owner) ---
  app.get("/api/admin/team", requireAdminAuth, requireAdminOwner, async (_req, res) => {
    try {
      res.json({ team: await adminAccounts.listAdminTeam() });
    } catch (err: any) {
      adminAccountError(res, err, "Couldn't load the team.");
    }
  });
  app.post("/api/admin/team", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const { name, email, role } = req.body as { name?: string; email?: string; role?: string };
    try {
      res.json(await adminAccounts.addAdminMember((req as AdminRequest).admin ?? null, String(name ?? ""), String(email ?? ""), String(role ?? "admin")));
    } catch (err: any) {
      adminAccountError(res, err, "Couldn't add that person.");
    }
  });
  app.post("/api/admin/team/:id/:action", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const actor = (req as AdminRequest).admin ?? null;
    const id = String(req.params.id);
    try {
      switch (req.params.action) {
        case "send-link": return res.json(await adminAccounts.resendAdminSetup(actor, id));
        case "reset-two-factor": await adminAccounts.resetAdminTwoFactor(actor, id); return res.json({ ok: true });
        case "remove": await adminAccounts.setAdminRemoved(actor, id, true); return res.json({ ok: true });
        case "restore": await adminAccounts.setAdminRemoved(actor, id, false); return res.json({ ok: true });
        case "notice-email": await adminAccounts.setAdminNoticeEmail(actor, id, String((req.body as any)?.email ?? "")); return res.json({ ok: true });
        default: return res.status(404).json({ message: "Unknown action" });
      }
    } catch (err: any) {
      adminAccountError(res, err, "That didn't work. Please try again.");
    }
  });
  app.get("/api/admin/activity", requireAdminAuth, requireAdminOwner, async (_req, res) => {
    try {
      res.json({ activity: await adminAccounts.listAdminActivity(200) });
    } catch (err: any) {
      adminAccountError(res, err, "Couldn't load activity.");
    }
  });

  // Every admin route below this line: owners pass, facilitators are held to
  // their assigned churches and permitted actions (server/facilitatorAccess.ts).
  app.use("/api/admin", requireAdminAuth, limitFacilitators);
  registerAdminMovementRoutes(app);
  registerAdminPayoutRoutes(app);
  // This week's list: everything for the owner, assigned churches only for a facilitator.
  const weeklyViewer = (req: any) => { const a = (req as AdminRequest).admin; return isOwner(a) ? null : a!.id; };
  app.get("/api/admin/weekly", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try { res.json(await weekly.weeklyReport(weeklyViewer(req))); } catch (err: any) { console.error("[weekly]", err?.message ?? err); res.status(500).json({ message: "This week's list could not be loaded." }); }
  });
  app.post("/api/admin/weekly/done", async (req, res) => {
    const key = String(req.body?.key ?? ""), done = req.body?.done !== false;
    try {
      if (!(await weekly.markDone(weeklyViewer(req), (req as AdminRequest).admin?.id ?? null, key, done))) return res.status(404).json({ message: "That item is no longer on your list." });
      await adminAccounts.logAdminActivity((req as AdminRequest).admin ?? null, done ? "Marked a weekly item done" : "Put a weekly item back", key).catch(() => {});
      res.json({ ok: true });
    } catch (err: any) { console.error("[weekly]", err?.message ?? err); res.status(500).json({ message: "Couldn't save that. Please try again." }); }
  });
  const waveFor = (req: any, wave: any) => isOwner((req as AdminRequest).admin) ? adminWave(wave) : facilitatorWave(adminWave(wave));

  // Record who did what for every administrator action on a church survey
  // (closing, journey updates, email resends, and opening reports).
  app.use("/api/admin/waves/:id", (req, res, next) => {
    // Capture the sub-path now: Express restores the full URL after this mount.
    const sub = req.path.replace(/^\/+/, "").replace(/\/+$/, "");
    const waveId = String(req.params.id);
    res.on("finish", () => {
      const admin = (req as AdminRequest).admin;
      if (admin === undefined || res.statusCode >= 400) return;
      const isView = req.method === "GET";
      if (isView && !/\.pdf$|^report$|^debriefing$/.test(sub)) return;
      let action: string;
      if (req.method === "POST" && sub === "close") action = "Closed survey";
      else if (req.method === "PATCH" && sub === "journey") action = `Updated survey journey (${Object.keys((req.body ?? {}) as object).join(", ") || "no fields"})`;
      else if (req.method === "PATCH" && sub === "response-limit") {
        const b = (req.body ?? {}) as { mode?: string; limit?: unknown };
        action = b.mode === "plan" ? "Set response limit to the plan default" : b.mode === "none" ? "Removed the response limit" : `Set response limit to ${String(b.limit)}`;
      }
      else if (req.method === "PATCH" && sub === "core-leaders") action = (req.body as any)?.enabled ? "Turned on the Core Leaders round" : "Turned off the Core Leaders round";
      else if (req.method === "POST" && sub === "core-leaders/generate") action = "Generated the Core Leaders Review";
      else if (req.method === "POST" && sub === "payment-link") action = "Copied survey payment link";
      else if (req.method === "POST" && sub === "mark-paid") action = `Marked survey paid outside Stripe (${String((req.body as any)?.method ?? "")})`;
      else if (req.method === "POST" && sub === "emails/resend") action = `Re-sent email (${String((req.body as any)?.type ?? "")})`;
      else if (isView) action = `Opened ${sub}`;
      else action = `${req.method} ${sub}`;
      void (async () => {
        let detail = `wave ${waveId}`;
        try {
          const wave = await storage.getWaveById(waveId);
          const church = wave ? await storage.getChurchById(wave.churchId) : undefined;
          if (church) detail = `${church.name} — ${wave!.label}`;
        } catch {}
        await adminAccounts.logAdminActivity(admin, action, detail);
      })();
    });
    next();
  });

  app.get("/api/admin/overview", requireAdminAuth, async (req, res) => {
    const churchById = new Map((await storage.getAllChurches()).map((c) => [c.id, c]));
    const admin = (req as AdminRequest).admin;
    const waves = (await storage.getAllWaves()).filter((w) => isOwner(admin) || canAccessChurch(admin, churchById.get(w.churchId) ?? {}));
    const overview = await Promise.all(
      waves.map(async (w) => {
        const church = churchById.get(w.churchId);
        const snapshot = await storage.getSnapshotByWave(w.id);
        return {
          wave: isOwner(admin) ? w : waveFor(req, w),
          churchName: church?.name ?? "Unknown",
          churchEmail: church?.primaryContactEmail ?? "",
          responseCount: w.status === "closed" ? snapshot?.respondentCount ?? 0 : await storage.countResponsesByWave(w.id),
          hasReport: !!snapshot,
          hasReportPdf: !!snapshot?.reportPdfPath,
          hasCommentsReportPdf: !!snapshot?.commentsReportPdfPath,
        };
      }),
    );
    res.json({ waves: overview });
  });

  // Facilitator assignment: every administrator who hasn't been removed can be assigned.
  app.get("/api/admin/facilitators", requireAdminAuth, requireAdminOwner, async (_req, res) => {
    try {
      const list = await adminAccounts.listFacilitators();
      res.json({ facilitators: list.map(({ id, name }) => ({ id, name })) });
    } catch (err: any) {
      adminAccountError(res, err, "Couldn't load facilitators.");
    }
  });
  app.patch("/api/admin/churches/:id/facilitator", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const church = await storage.getChurchById(String(req.params.id));
    if (!church) return res.status(404).json({ message: "Church not found" });
    const raw = (req.body as { adminId?: string | null })?.adminId;
    const adminId = raw ? String(raw) : null;
    const facilitator = adminId ? await adminAccounts.getFacilitator(adminId) : null;
    if (adminId && !facilitator) return res.status(400).json({ message: "That facilitator isn't an active administrator." });
    const updated = await storage.setChurchFacilitator(church.id, adminId);
    await adminAccounts.logAdminActivity((req as AdminRequest).admin ?? null, "Assigned facilitator", `${church.name}: ${facilitator?.name ?? "unassigned"}`).catch(() => {});
    res.json({ church: sanitizeChurch(updated ?? church) });
  });

  // Church team, for support: see who can sign in, add someone on the church's behalf, resend an invite.
  app.get("/api/admin/churches/:id/team", requireAdminAuth, async (req, res) => {
    const church = await storage.getChurchById(String(req.params.id));
    if (!church) return res.status(404).json({ message: "Church not found" });
    const members = await team.listMembers(church.id);
    res.json({ holder: { name: church.primaryContactName, email: church.primaryContactEmail, lastSignInAt: church.lastSignInAt }, members: members.map(team.publicMember), maxMembers: team.MAX_TEAM_MEMBERS });
  });
  app.post("/api/admin/churches/:id/team", requireAdminAuth, async (req, res) => {
    const church = await storage.getChurchById(String(req.params.id));
    if (!church) return res.status(404).json({ message: "Church not found" });
    const { name, email } = req.body as { name?: string; email?: string };
    try {
      const member = await team.addMember(church, { name: String(name ?? ""), email: String(email ?? "") }, `admin:${(req as AdminRequest).admin?.name ?? "admin"}`);
      const sent = await team.sendInvite(member, church, church.primaryContactName);
      await adminAccounts.logAdminActivity((req as AdminRequest).admin ?? null, "Added church team member", `${church.name}: ${member.name} <${member.email}>`).catch(() => {});
      res.status(201).json({ member: team.publicMember(member), emailStatus: sent.status });
    } catch (err: any) {
      if (err instanceof team.TeamError) return res.status(err.status).json({ message: err.message });
      console.error("[team] admin add failed:", err?.message ?? err);
      res.status(500).json({ message: "Couldn't add that person." });
    }
  });
  app.post("/api/admin/churches/:id/team/:memberId/resend", requireAdminAuth, async (req, res) => {
    const church = await storage.getChurchById(String(req.params.id));
    const member = await team.getMemberById(String(req.params.memberId));
    if (!church || !member || member.churchId !== church.id) return res.status(404).json({ message: "Team member not found" });
    if (member.passwordHash) return res.status(400).json({ message: `${member.name} has already joined. They can use Forgot password if needed.` });
    const sent = await team.sendInvite(member, church, church.primaryContactName);
    await adminAccounts.logAdminActivity((req as AdminRequest).admin ?? null, "Resent church team invite", `${church.name}: ${member.name}`).catch(() => {});
    res.json({ ok: true, emailStatus: sent.status });
  });
  app.delete("/api/admin/churches/:id/team/:memberId", requireAdminAuth, async (req, res) => {
    const churchId = String(req.params.id), memberId = String(req.params.memberId);
    const member = await team.getMemberById(memberId);
    try {
      await team.removeMember(churchId, memberId);
      await destroySessionsForPerson(churchId, memberId).catch(() => {});
      await adminAccounts.logAdminActivity((req as AdminRequest).admin ?? null, "Removed church team member", `${member?.name ?? memberId}`).catch(() => {});
      res.json({ ok: true });
    } catch (err: any) {
      if (err instanceof team.TeamError) return res.status(err.status).json({ message: err.message });
      res.status(500).json({ message: "Couldn't remove that person." });
    }
  });

  // Delete account (December 2026): owner only, and only for accounts that never
  // purchased a survey and have no responses, reports or admin-entered surveys.
  const isOwnerAdmin = (req: any) => { const a = (req as AdminRequest).admin; return !a || a.role === "owner"; };
  app.get("/api/admin/churches/:id/deletable", requireAdminAuth, async (req, res) => {
    const church = await storage.getChurchById(String(req.params.id));
    if (!church) return res.status(404).json({ message: "Church not found" });
    const reasons = await protectionReasons(church);
    res.json({ deletable: reasons.length === 0, reasons, canDelete: isOwnerAdmin(req) });
  });
  app.delete("/api/admin/churches/:id", requireAdminAuth, async (req, res) => {
    if (!isOwnerAdmin(req)) return res.status(403).json({ message: "Only an owner can delete church accounts." });
    const result = await deleteChurchNow(String(req.params.id));
    if (!result.deleted) {
      if (result.reasons[0] === "account not found") return res.status(404).json({ message: "Church not found" });
      return res.status(409).json({ message: `This account can't be deleted: it ${result.reasons.join(", ")}.`, reasons: result.reasons });
    }
    await adminAccounts.logAdminActivity((req as AdminRequest).admin ?? null, "Deleted church account", `${result.churchName ?? req.params.id} (never purchased)`).catch(() => {});
    res.json({ ok: true });
  });

  // Grouped by church — contact info + every survey wave that church has run.
  app.get("/api/admin/churches", requireAdminAuth, async (req, res) => {
    const admin = (req as AdminRequest).admin;
    const allChurches = (await storage.getAllChurches()).filter((c) => canAccessChurch(admin, c));
    const allWaves = await storage.getAllWaves();
    const allLegacySnapshots = await storage.getAllLegacySnapshots();
    const result = await Promise.all(
      allChurches
        .map(async (church) => {
          const waves = await Promise.all(
            allWaves
              .filter((w) => w.churchId === church.id)
              .map(async (w) => {
                const snapshot = await storage.getSnapshotByWave(w.id);
                const debriefing = await storage.getDebriefingReportByWave(w.id);
                return {
                  wave: waveFor(req, w),
                  responseCount: w.status === "closed" ? snapshot?.respondentCount ?? 0 : await storage.countResponsesByWave(w.id),
                  hasReport: !!snapshot,
                  hasReportPdf: !!snapshot?.reportPdfPath,
                  hasCommentsReportPdf: !!snapshot?.commentsReportPdfPath,
                  hasDebriefingReport: !!debriefing,
                  hasDebriefingReportPdf: !!debriefing,
                  hasSurveyReviewPdf: !!debriefing?.surveyReviewPdfPath,
                  hasFacilitatorPdf: !!debriefing?.facilitatorPdfPath,
                  ...await coreLeadersStatus(w),
                  ...(w.multiSite ? { campuses: (await multiSite.listWaveCampuses(w.id)).map((c) => multiSite.adminCampus(c, w, isOwner(admin))) } : {}),
                };
              }),
          );
          const statusRank = (status: string) => (status === "closed" ? 1 : 0);
          waves.sort((a, b) => {
            const rankDiff = statusRank(a.wave.status) - statusRank(b.wave.status);
            if (rankDiff !== 0) return rankDiff;
            return a.wave.createdAt < b.wave.createdAt ? 1 : -1;
          });
          const legacySnapshots = allLegacySnapshots
            .filter((s) => s.churchId === church.id)
            .map((s) => ({
              id: s.id,
              respondentCount: s.respondentCount,
              // Imported printed percentages cannot establish a category count.
              summary: { ...JSON.parse(s.summaryJson), demographics: {} },
              sourceFileNote: s.sourceFileNote,
              createdAt: s.createdAt,
            }));
          const purchased = waves.some((e) => ["paid", "refunded"].includes(String(e.wave.paymentStatus)) || !!e.wave.paidAt);
          return {
            church: sanitizeChurch(church),
            waves,
            legacySnapshots,
            // Shown on "Registered, no purchase" accounts; informational only.
            scheduledDeletion: !purchased && legacySnapshots.length === 0 && !isDemoChurch(church.id) && !church.primaryContactEmail.startsWith("legacy+")
              ? scheduledDeletionDate(church)
              : null,
          };
        }),
    );
    result.sort((a, b) => (a.church.createdAt < b.church.createdAt ? 1 : -1));
    res.json({ churches: result });
  });

  // -------------------------------------------------------------------
  // Admin-entered church survey with a custom price (see server/manualSurvey.ts)
  // -------------------------------------------------------------------
  app.post("/api/admin/manual-surveys", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const admin = (req as AdminRequest).admin;
    const parsed = adminManualSurveySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the form and try again." });
    const d = parsed.data;
    if (d.paymentMethod === "stripe" && !isStripeConfigured()) {
      return res.status(503).json({ message: "Stripe is not configured, so a card payment link can't be created. Choose Paid outside Stripe or Complimentary." });
    }

    let church;
    let createdChurch = false;
    if (d.churchId) {
      church = await storage.getChurchById(d.churchId);
      if (!church) return res.status(404).json({ message: "That church account was not found." });
      if (isDemoChurch(church.id)) return res.status(403).json({ message: "The shared demo is read-only." });
      if (church.passwordHash === "legacy-no-login") return res.status(409).json({ message: "This is a historical record without a login. Enter the church as a new account with its contact's email instead." });
    } else {
      const nc = d.newChurch!;
      if (await storage.getChurchByEmail(nc.primaryContactEmail)) {
        return res.status(409).json({ message: "An account with this email already exists. Choose it under Existing church instead." });
      }
      // Random, never-shared password: the church chooses its own through the setup link.
      const passwordHash = await bcrypt.hash(randomBytes(32).toString("base64url"), 10);
      church = await storage.createChurch({ name: nc.name, primaryContactName: nc.primaryContactName, primaryContactEmail: nc.primaryContactEmail, primaryContactPhone: nc.primaryContactPhone || undefined, region: nc.region || undefined }, passwordHash);
      createdChurch = true;
    }

    const existingWaves = await storage.getWavesByChurch(church.id);
    if (existingWaves.some((w) => w.paymentStatus === "paid" && w.status !== "closed")) {
      return res.status(409).json({ message: `${church.name} already has a purchased survey that is not closed. Complete or close it before adding another.` });
    }

    const tier = tierForAdults(d.minSampleSize);
    const priceCents = Math.round(d.price * 100);
    let wave = await storage.createWave(church.id, { label: d.label, minSampleSize: d.minSampleSize, sizeTier: tier }, priceCents, d.currency, {
      pricingSource: "admin_custom",
      paymentMethod: d.paymentMethod,
      adminNote: d.adminNote || null,
      paymentLinkToken: d.paymentMethod === "stripe" ? newPaymentLinkToken() : null,
    });

    let checkoutUrl: string | null = null;
    if (d.paymentMethod === "stripe") {
      try {
        checkoutUrl = (await createCustomCheckout(wave, church)).url;
      } catch (err: any) {
        await storage.deleteUnpaidWave(wave.id);
        console.error("Admin custom checkout creation failed:", err?.message ?? err);
        return res.status(502).json({ message: `Stripe could not create the checkout (${String(err?.message ?? "unknown error")}). No survey was added${createdChurch ? "; the church account was created and can be chosen under Existing church" : ""}.` });
      }
    } else {
      wave = (await storage.markWavePaidOutsideStripe(wave.id, d.paymentMethod)) ?? wave;
    }

    let emailStatus: string = "not sent";
    if (d.emailChurch) {
      const setupUrl = createdChurch ? await createAccountSetupLink(church.id) : null;
      // Stripe: one email with the payment link (purchase confirmation follows payment).
      // Paid outside Stripe: the standard purchase confirmation, plus a password-setup email for a new account.
      if (d.paymentMethod === "stripe" || setupUrl) {
        const result = await sendManualSurveyEmail(church, wave, { setupUrl });
        emailStatus = result.status;
      }
      if (d.paymentMethod !== "stripe") {
        void onWavePaid(wave.id);
        emailStatus = emailStatus === "not sent" ? "sent" : emailStatus;
      }
    }

    await adminAccounts.logAdminActivity(admin, `Added church survey manually (${formatPrice(priceCents, d.currency)}, ${d.paymentMethod}${createdChurch ? ", new account" : ""})`, `${church.name} — ${wave.label}`);
    res.status(201).json({
      church: sanitizeChurch(church),
      wave: adminWave(wave),
      createdChurch,
      checkoutUrl,
      paymentLinkUrl: paymentLinkUrl(wave),
      emailStatus,
    });
  });

  // Stable payment link for an unpaid admin-entered survey (opens a live Stripe Checkout).
  app.post("/api/admin/waves/:id/payment-link", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (!isAdminCustomStripeWave(wave) || wave.paymentStatus !== "unpaid" || !wave.paymentLinkToken) {
      return res.status(409).json({ message: "Only an unpaid survey entered by an administrator for card payment has a payment link." });
    }
    res.json({ paymentLinkUrl: paymentLinkUrl(wave) });
  });

  // The church paid an admin-entered survey outside Stripe after all (or it became complimentary).
  app.post("/api/admin/waves/:id/mark-paid", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const method = (req.body as any)?.method;
    if (method !== "offline" && method !== "complimentary") return res.status(400).json({ message: "Choose Paid outside Stripe or Complimentary." });
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (wave.pricingSource !== "admin_custom" || wave.paymentStatus !== "unpaid" || wave.status !== "pending_payment") {
      return res.status(409).json({ message: "Only an unpaid survey entered by an administrator can be marked paid here." });
    }
    // A card payment may already be under way; never double-record it.
    if (wave.stripeCheckoutSessionId) {
      try {
        const session = await retrieveCheckoutSession(wave.stripeCheckoutSessionId);
        if (session.payment_status === "paid" || session.status === "complete") {
          return res.status(409).json({ message: "Stripe shows a card payment for this survey. Refresh to see it." });
        }
      } catch { /* Stripe unreachable: allow the manual record */ }
    }
    const updated = await storage.markWavePaidOutsideStripe(wave.id, method);
    if (updated?.paymentStatus === "paid") void onWavePaid(wave.id);
    res.json({ wave: adminWave(updated) });
  });

  // Public: the stable "Pay for your survey" link emailed to a church.
  app.get("/pay/:token", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex");
    const page = (title: string, body: string) => res.status(200).type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#28251d;line-height:1.6"><p style="font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#356a65;font-size:13px">Jesus Journey</p><h1 style="font-size:22px">${title}</h1><p>${body}</p><p><a href="/#/dashboard" style="color:#356a65">Open your dashboard</a> · <a href="mailto:admin@jesusjourney.life" style="color:#356a65">admin@jesusjourney.life</a></p></body></html>`);
    const wave = await storage.getWaveByPaymentLinkToken(String(req.params.token));
    if (!wave) return page("This payment link is not valid", "Please check the link in your email, or contact us and we will send a new one.");
    if (wave.paymentStatus === "paid") return page("This survey is already paid", "Thank you. Your payment has been received. Sign in to your dashboard for your next step, booking your Survey Orientation.");
    try {
      const outcome = await openCustomCheckout(wave, onWavePaid);
      if (outcome.kind === "open") return res.redirect(303, outcome.url);
      if (outcome.kind === "paid") return page("This survey is already paid", "Thank you. Your payment has been received. Sign in to your dashboard for your next step.");
      if (outcome.kind === "processing") return page("Your payment is being processed", "Stripe is still confirming your payment. You will receive a receipt by email once it completes.");
      return page("This payment link is no longer active", "Please contact us and we will help you complete your survey purchase.");
    } catch (err: any) {
      console.error("Payment link checkout failed:", err?.message ?? err);
      return page("We couldn't open checkout just now", "No payment was taken. Please try again in a few minutes, or contact us if this keeps happening.");
    }
  });

  app.post("/api/admin/waves/:id/close", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (isDemoChurch(wave.churchId)) return res.status(403).json({ message: "The shared demo is read-only." });
    if (!acceptsResponses(wave)) return res.status(409).json({ message: "Only an activated paid survey can be force closed." });
    if (wave.status === "closed") return res.status(409).json({ message: "Already closed" });
    try {
      const closed = await closeSurvey(wave.id, true);
      void onReportsReady(wave.id);
      res.json(closed);
    } catch (err) {
      if (err instanceof SurveyCloseError) return res.status(err.status).json({ message: err.message, code: err.code });
      throw err;
    }
  });

  app.get("/api/admin/waves/:id/report", requireAdminAuth, async (req, res) => {
    const snapshot = await storage.getSnapshotByWave(String(req.params.id));
    if (!snapshot) return res.status(404).json({ message: "Report not yet available" });
    res.json({ snapshot: { ...safeSnapshot(snapshot), summary: projectDemographicSummary(JSON.parse(snapshot.summaryJson)) } });
  });

  app.get("/api/admin/waves/:id/report.pdf", requireAdminAuth, async (req, res) => {
    const snapshot = await storage.getSnapshotByWave(String(req.params.id));
    if (!snapshot?.reportPdfPath) {
      return res.status(404).json({ message: "Full PDF report is not available for this wave" });
    }
    const pdfBuffer = await fetchReportPdf(snapshot.reportPdfPath);
    if (!pdfBuffer) {
      return res.status(404).json({ message: "Full PDF report is not available for this wave" });
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="Our-Journey-with-Jesus-Report.pdf"');
    res.send(await projectChurchPdf(pdfBuffer));
  });

  app.get("/api/admin/waves/:id/comments-wordcloud.pdf", requireAdminAuth, async (req, res) => {
    const waveId = String(req.params.id);
    const snapshot = await storage.getSnapshotByWave(waveId);
    if (!snapshot?.commentsReportPdfPath) {
      return res.status(404).json({ message: "Comments wordcloud is not available for this wave" });
    }
    try {
      const pdfBuffer = await getWordcloudPdf(waveId, snapshot.commentsReportPdfPath);
      if (!pdfBuffer) return res.status(404).json({ message: "Comments wordcloud is not available for this wave" });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", 'attachment; filename="Comments-Wordcloud.pdf"');
      res.send(pdfBuffer);
    } catch (err) {
      console.error("Comments wordcloud failed for wave", waveId, err);
      res.status(500).json({ message: "The comments wordcloud could not be prepared." });
    }
  });

  app.get("/api/admin/waves/:id/comments-report.pdf", requireAdminAuth, async (req, res) => {
    const snapshot = await storage.getSnapshotByWave(String(req.params.id));
    if (!snapshot?.commentsReportPdfPath) {
      return res.status(404).json({ message: "Comments report is not available for this wave" });
    }
    const pdfBuffer = await fetchReportPdf(snapshot.commentsReportPdfPath);
    if (!pdfBuffer) {
      return res.status(404).json({ message: "Comments report is not available for this wave" });
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="Comments-Report.pdf"');
    res.send(pdfBuffer);
  });

  // Multi-site campuses: saved reports, campus debrief dates and refunds.
  for (const kind of Object.keys(multiSite.CAMPUS_PDF_ROUTES) as multiSite.CampusPdfKind[]) {
    app.get(`/api/admin/waves/:id/campuses/:campusId/${multiSite.CAMPUS_PDF_ROUTES[kind]}`, requireAdminAuth, async (req, res) => {
      await sendCampusPdf(res, String(req.params.id), String(req.params.campusId), kind, "attachment");
    });
  }
  const campusDebriefSchema = z.object({ bookedAt: calendarDate.nullable().optional(), completed: z.boolean().optional(), ledByOwner: z.boolean().optional() });
  app.patch("/api/admin/waves/:id/campuses/:campusId/debrief", requireAdminAuth, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    const site = wave ? await multiSite.getWaveCampus(wave.id, String(req.params.campusId)) : undefined;
    if (!wave || !site) return res.status(404).json({ message: "Campus not found" });
    const parsed = campusDebriefSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Invalid update" });
    if (site.debriefFeeCents <= 0) return res.status(409).json({ message: "This campus did not buy a campus debrief." });
    if (wave.status === "closed" && site.reportStatus !== "reported") return res.status(409).json({ message: "This campus has no report of its own, so there is no campus debrief." });
    if (parsed.data.completed && wave.status !== "closed") return res.status(409).json({ message: "The campus debrief follows survey closure." });
    // The payout is recorded first, as for main debriefs, and taken back if the change cannot be saved.
    const completing = parsed.data.completed === true && !site.debriefCompletedAt, undoing = parsed.data.completed === false && !!site.debriefCompletedAt;
    try {
      if (completing && !(parsed.data.ledByOwner && isOwner((req as AdminRequest).admin))) {
        const church = await storage.getChurchById(wave.churchId);
        if (church) await payouts.recordEarning(wave, church, site);
      }
      if (undoing) await payouts.withdrawEarning(payouts.campusItemId(site));
    } catch (err) {
      if (err instanceof payouts.PayoutError) return res.status(err.status).json({ message: err.message });
      throw err;
    }
    const save = multiSite.updateCampusDebrief(site.id, {
      ...(parsed.data.bookedAt !== undefined ? { debriefBookedAt: parsed.data.bookedAt } : {}),
      ...(parsed.data.completed !== undefined ? { debriefCompletedAt: parsed.data.completed ? site.debriefCompletedAt ?? new Date() : null } : {}),
    });
    try { await save; } catch (err) { if (completing) await payouts.withdrawEarning(payouts.campusItemId(site)); throw err; }
    res.json({ ok: true });
  });
  app.post("/api/admin/waves/:id/campuses/:campusId/refund", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    try {
      const refund = await multiSite.refundCampus(wave, String(req.params.campusId));
      await adminAccounts.logAdminActivity((req as AdminRequest).admin, "Refunded campus fees", `${(refund.amountCents / 100).toFixed(2)} ${refund.currency.toUpperCase()} on survey ${wave.id}`);
      res.json({ ok: true, ...refund });
    } catch (err) {
      if (err instanceof multiSite.CampusError) return res.status(err.status).json({ message: err.message });
      throw err;
    }
  });

  // Phase 1 facilitator controls. Booking dates are informational; only an
  // authorized admin marking orientation complete unlocks activation.
  const journeySchema = z.object({
    orientationBookedAt: calendarDate.nullable().optional(),
    orientationCompleted: z.boolean().optional(),
    debriefBookedAt: calendarDate.nullable().optional(),
    debriefCompleted: z.boolean().optional(),
  });
  app.patch("/api/admin/waves/:id/journey", requireAdminAuth, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (isDemoChurch(wave.churchId)) return res.status(403).json({ message: "The shared demo is read-only." });
    if (wave.paymentStatus !== "paid") return res.status(409).json({ message: "Only a paid survey has an orientation and debrief." });
    const parsed = journeySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Invalid update" });
    const p = parsed.data;
    const update: Parameters<typeof storage.updateWaveJourney>[1] = {};
    if (p.orientationBookedAt !== undefined) update.orientationBookedAt = p.orientationBookedAt;
    if (p.orientationCompleted === true && !wave.orientationCompletedAt) {
      if (wave.status === "closed") return res.status(409).json({ message: "This survey is already closed." });
      update.orientationCompletedAt = new Date();
    }
    if (p.orientationCompleted === false && wave.orientationCompletedAt) {
      if (wave.status !== "not_started") return res.status(409).json({ message: "Orientation cannot be undone after the survey has been activated." });
      update.orientationCompletedAt = null;
    }
    if (p.debriefBookedAt !== undefined) update.debriefBookedAt = p.debriefBookedAt;
    if (p.debriefCompleted !== undefined) {
      if (wave.status !== "closed") return res.status(409).json({ message: "The results debrief follows survey closure." });
      update.debriefCompletedAt = p.debriefCompleted ? (wave.debriefCompletedAt ?? new Date()) : null;
    }
    // What a facilitator is owed is saved first, so a completed debrief can never be missed.
    try {
      if (update.orientationCompletedAt || (update.debriefCompletedAt && !wave.debriefCompletedAt)) {
        const church = await storage.getChurchById(wave.churchId);
        if (church && update.orientationCompletedAt) await payouts.recordOrientation(wave.id, church.assignedAdminId ?? null);
        if (church && update.debriefCompletedAt) await payouts.recordEarning(wave, church);
      }
      if (update.debriefCompletedAt === null && wave.debriefCompletedAt) await payouts.withdrawEarning(wave.id);
    } catch (err) {
      if (err instanceof payouts.PayoutError) return res.status(err.status).json({ message: err.message });
      throw err;
    }
    const updated = await storage.updateWaveJourney(wave.id, update);
    if (update.orientationCompletedAt) void onOrientationCompleted(wave.id);
    if (update.debriefCompletedAt && !wave.debriefCompletedAt) void onDebriefCompleted(wave.id);
    // First time a debrief date is recorded for a closed survey: email the church its Survey Review (sent once).
    if (update.debriefBookedAt && !wave.debriefBookedAt && wave.status === "closed") void onDebriefBooked(wave.id);
    res.json({ wave: waveFor(req, updated) });
  });

  // Owner-only: change a survey's response limit regardless of the tier
  // purchased. Allowed any time before the survey closes, including after it
  // has launched; the new limit applies to the next participant who joins.
  app.patch("/api/admin/waves/:id/response-limit", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (isDemoChurch(wave.churchId)) return res.status(403).json({ message: "The shared demo is read-only." });
    if (wave.status === "closed") return res.status(409).json({ message: "This survey is closed, so its response limit can no longer change." });
    const body = (req.body ?? {}) as { mode?: string; limit?: unknown };
    let override: number | null;
    if (body.mode === "plan") override = null;
    else if (body.mode === "none") override = 0;
    else if (body.mode === "custom") {
      const n = Number(body.limit);
      if (!Number.isInteger(n) || n < 1 || n > 100000) return res.status(400).json({ message: "Enter a whole number of responses from 1 to 100,000." });
      override = n;
    } else return res.status(400).json({ message: "Choose the plan limit, a custom limit, or no limit." });
    const updated = await storage.setWaveResponseLimitOverride(wave.id, override);
    const responses = await storage.countResponsesByWave(wave.id);
    res.json({ wave: adminWave(updated), responses });
  });

  // -------------------------------------------------------------------
  // Core Leaders Review. The owner switches the round on per survey; that
  // gives the survey a second join code for core leaders. Once at least
  // CORE_LEADERS_MINIMUM leaders have answered, an administrator generates a
  // preliminary review of just their answers while the survey stays open.
  // The leaders' answers remain in the survey and in the final reports.
  // -------------------------------------------------------------------
  app.patch("/api/admin/waves/:id/core-leaders", requireAdminAuth, requireAdminOwner, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (isDemoChurch(wave.churchId)) return res.status(403).json({ message: "The shared demo is read-only." });
    if (wave.status === "closed") return res.status(409).json({ message: "This survey is closed, so the Core Leaders round can no longer change." });
    const enabled = (req.body as { enabled?: unknown })?.enabled;
    if (typeof enabled !== "boolean") return res.status(400).json({ message: "Choose on or off." });
    // Leader answers carry no campus, so they could not be counted in a campus report.
    if (enabled && wave.multiSite) return res.status(409).json({ message: "The Core Leaders round is not available for a multi-site survey yet." });
    const updated = await storage.setWaveCoreLeaders(wave.id, enabled);
    res.json({ wave: adminWave(updated), ...await coreLeadersStatus(updated!) });
  });

  app.post("/api/admin/waves/:id/core-leaders/generate", requireAdminAuth, async (req, res) => {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (isDemoChurch(wave.churchId)) return res.status(403).json({ message: "The shared demo is read-only." });
    if (!wave.coreLeadersEnabled) return res.status(409).json({ message: "Turn on the Core Leaders round for this survey first." });
    if (wave.status === "closed") return res.status(409).json({ message: "This survey is closed. Its leader answers are now part of the final reports." });
    if (leaderReviewsInProgress.has(wave.id)) return res.status(409).json({ message: "The Core Leaders Review is already being prepared. Please wait a moment." });
    leaderReviewsInProgress.add(wave.id);
    try {
      const rows = (await storage.getResponsesByWave(wave.id)).filter(row => row.isCoreLeader);
      if (rows.length < CORE_LEADERS_MINIMUM) {
        return res.status(409).json({ message: `The Core Leaders Review needs at least ${CORE_LEADERS_MINIMUM} leader responses. So far there are ${rows.length}.` });
      }
      const church = await storage.getChurchById(wave.churchId);
      const result = await generateLeadersReviewPdfs({ waveId: wave.id, churchName: church?.name ?? "Your Church", rows });
      if (!result.ok || !result.surveyReviewKey || !result.facilitatorKey) {
        console.error("Core Leaders Review failed", wave.id, result.error);
        return res.status(503).json({ message: "The Core Leaders Review could not be prepared. Nothing has changed in the survey; please try again." });
      }
      await storage.upsertLeaderReview({
        waveId: wave.id, churchId: wave.churchId, respondentCount: rows.length,
        reviewPdfPath: result.surveyReviewKey, facilitatorPdfPath: result.facilitatorKey, summaryJson: result.summaryJson ?? null,
      });
      res.json(await coreLeadersStatus(wave));
    } finally {
      leaderReviewsInProgress.delete(wave.id);
    }
  });

  for (const [route, field, filename] of [
    ["leaders-review.pdf", "reviewPdfPath", LEADERS_REVIEW_FILENAME],
    ["leaders-facilitator.pdf", "facilitatorPdfPath", LEADERS_FACILITATOR_FILENAME],
  ] as const) {
    app.get(`/api/admin/waves/:id/${route}`, requireAdminAuth, async (req, res) => {
      const review = await storage.getLeaderReviewByWave(String(req.params.id));
      const key = review?.[field];
      if (!key) return res.status(404).json({ message: "The Core Leaders Review has not been generated for this survey" });
      const pdf = await fetchReportPdf(key);
      if (!pdf) return res.status(503).json({ message: "The saved report could not be loaded. Please try again." });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(pdf);
    });
  }

  app.get("/api/admin/waves/:id/emails", requireAdminAuth, async (req, res) => {
    const events = await storage.getEmailEventsByWave(String(req.params.id));
    res.json({
      events: events.map((e) => ({ ...e, label: e.eventType === followups.FOLLOWUP_EVENT_TYPE ? followups.FOLLOWUP_EVENT_LABEL : (EMAIL_TYPE_LABELS as Record<string, string>)[e.eventType] ?? e.eventType })),
      resendable: RESENDABLE.map((type) => ({ type, label: EMAIL_TYPE_LABELS[type] })),
    });
  });

  app.post("/api/admin/waves/:id/emails/resend", requireAdminAuth, async (req, res) => {
    const type = String(req.body?.eventType ?? "") as ClientEmailType;
    if (!RESENDABLE.includes(type)) return res.status(400).json({ message: "This message cannot be resent manually." });
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) return res.status(404).json({ message: "Wave not found" });
    if (isDemoChurch(wave.churchId)) return res.status(403).json({ message: "The shared demo is read-only." });
    try {
      res.json({ outcomes: await adminResend(type, wave.id) });
    } catch (err: any) {
      res.status(409).json({ message: err?.message ?? "Could not resend" });
    }
  });

  // ---- Debrief follow-up drafts (Fathom transcript or pasted notes) --------
  // Drafts only: a person reviews, edits and sends. Transcripts aren't stored.
  async function followupContext(req: any, res: any) {
    const wave = await storage.getWaveById(String(req.params.id));
    if (!wave) { res.status(404).json({ message: "Wave not found" }); return null; }
    const church = await storage.getChurchById(wave.churchId);
    if (!church) { res.status(404).json({ message: "Church not found" }); return null; }
    return { wave, church };
  }
  const followupError = (res: any, err: any) => res.status(err instanceof followups.FollowupError ? err.status : 500)
    .json({ message: err instanceof followups.FollowupError ? err.message : "Something went wrong with the follow-up draft." });

  app.get("/api/admin/waves/:id/followup", requireAdminAuth, async (req, res) => {
    const ctx = await followupContext(req, res); if (!ctx) return;
    try {
      res.json({
        followup: await followups.getFollowup(ctx.wave.id),
        recipients: followups.followupRecipients(ctx.church).map((r) => r.email),
        aiConfigured: followups.aiConfigured(), fathomConfigured: followups.fathomConfigured(),
      });
    } catch (err) { followupError(res, err); }
  });

  app.post("/api/admin/waves/:id/followup/draft", requireAdminAuth, async (req, res) => {
    const ctx = await followupContext(req, res); if (!ctx) return;
    if (isDemoChurch(ctx.church.id)) return res.status(403).json({ message: "The shared demo is read-only." });
    if (ctx.wave.status !== "closed") return res.status(409).json({ message: "Follow-up drafts are for closed surveys after the debrief." });
    const text = String((req.body as any)?.text ?? "");
    const admin = (req as AdminRequest).admin ?? null;
    try {
      const followup = await followups.draftFromText(ctx.church, ctx.wave, text, { source: "pasted", fallbackSigner: admin?.name ?? null });
      await adminAccounts.logAdminActivity(admin, "Drafted debrief follow-up", `${ctx.church.name} (from pasted transcript)`).catch(() => {});
      res.json({ followup });
    } catch (err) { followupError(res, err); }
  });

  app.put("/api/admin/waves/:id/followup", requireAdminAuth, async (req, res) => {
    const ctx = await followupContext(req, res); if (!ctx) return;
    if (isDemoChurch(ctx.church.id)) return res.status(403).json({ message: "The shared demo is read-only." });
    try {
      const followup = await followups.saveFollowupEdits(ctx.wave.id, String((req.body as any)?.subject ?? ""), String((req.body as any)?.body ?? ""));
      res.json({ followup });
    } catch (err) { followupError(res, err); }
  });

  app.post("/api/admin/waves/:id/followup/send", requireAdminAuth, async (req, res) => {
    const ctx = await followupContext(req, res); if (!ctx) return;
    if (isDemoChurch(ctx.church.id)) return res.status(403).json({ message: "The shared demo is read-only." });
    const admin = (req as AdminRequest).admin ?? null;
    try {
      const result = await followups.sendFollowup(ctx.church, ctx.wave, admin?.name ?? "Shared admin login");
      await adminAccounts.logAdminActivity(admin, "Sent debrief follow-up", `${ctx.church.name} → ${result.followup.sentTo}`).catch(() => {});
      res.json(result);
    } catch (err) { followupError(res, err); }
  });

  // Fathom "new meeting content ready" webhook (Standard Webhooks signature).
  // Responds right away; matching and drafting continue in the background.
  app.post("/api/fathom/webhook", async (req, res) => {
    const secret = process.env.FATHOM_WEBHOOK_SECRET;
    if (!secret) return res.status(503).json({ error: "Fathom webhook not configured" });
    const rawBody = req.rawBody as Buffer | undefined;
    if (!rawBody) return res.status(400).json({ error: "Missing body" });
    const check = followups.verifyFathomSignature(rawBody, req.headers as any, secret);
    if (!check.valid) {
      console.error("Fathom webhook signature verification failed:", check.reason);
      return res.status(400).json({ error: "Invalid signature" });
    }
    res.json({ ok: true });
    followups.handleFathomMeeting(req.body ?? {})
      .then((outcome) => console.log("Fathom webhook:", outcome))
      .catch((err) => console.error("Fathom webhook handling error:", err?.message ?? err));
  });

  // Admin-only internal analysis report — never exposed to church accounts.
  app.get("/api/admin/waves/:id/debriefing", requireAdminAuth, async (req, res) => {
    const debriefing = await storage.getDebriefingReportByWave(String(req.params.id));
    if (!debriefing) return res.status(404).json({ message: "Debriefing report is not yet available" });
    const { reportJson, ...metadata } = debriefing;
    res.json({ debriefing: { ...metadata, report: projectReportForDisplay(JSON.parse(reportJson)) } });
  });

  // Survey Review (church-facing) and Facilitator's Report, saved at close.
  for (const [route, field, filename] of [
    ["survey-review.pdf", "surveyReviewPdfPath", SURVEY_REVIEW_FILENAME],
    ["facilitator.pdf", "facilitatorPdfPath", FACILITATOR_FILENAME],
  ] as const) {
    app.get(`/api/admin/waves/:id/${route}`, requireAdminAuth, async (req, res) => {
      const debriefing = await storage.getDebriefingReportByWave(String(req.params.id));
      const key = debriefing?.[field];
      if (!key) return res.status(404).json({ message: "This report is not available for this survey" });
      const pdf = await fetchReportPdf(key);
      if (!pdf) return res.status(503).json({ message: "The saved report could not be loaded. Please try again." });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(pdf);
    });
  }

  app.get("/api/admin/waves/:id/debriefing.pdf", requireAdminAuth, async (req, res) => {
    const debriefing = await storage.getDebriefingReportByWave(String(req.params.id));
    if (!debriefing) {
      return res.status(404).json({ message: "Debriefing report PDF is not available for this wave" });
    }
    let pdfBuffer: Buffer;
    try {
      pdfBuffer = await renderDebriefingPdfBuffer(JSON.parse(debriefing.reportJson));
    } catch (error) {
      console.error("Debriefing PDF render failed", error);
      return res.status(503).json({ message: "The paired PDF could not be prepared. Your saved report is unchanged; please try again." });
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="Debriefing-Report.pdf"');
    res.send(pdfBuffer);
  });

  // -------------------------------------------------------------------
  // Calendly webhook — a booked orientation records its date (stopping reminders);
  // a booked "Debriefing Call" records its date and emails the Survey Review once. Signed with CALENDLY_WEBHOOK_SIGNING_KEY.
  app.post("/api/calendly/webhook", async (req, res) => {
    const key = process.env.CALENDLY_WEBHOOK_SIGNING_KEY;
    if (!key) return res.status(503).json({ error: "Calendly webhook not configured" });
    const rawBody = req.rawBody as Buffer | undefined;
    if (!rawBody) return res.status(400).json({ error: "Missing body" });
    const check = verifyCalendlySignature(rawBody, req.headers["calendly-webhook-signature"] as string | undefined, key);
    if (!check.valid) {
      console.error("Calendly webhook signature verification failed:", check.reason);
      return res.status(400).json({ error: "Invalid signature" });
    }
    try {
      const outcome = await handleCalendlyEvent(req.body);
      console.log("Calendly webhook:", req.body?.event, outcome);
      res.json({ ok: true, outcome });
    } catch (err: any) {
      console.error("Calendly webhook handling error:", err?.message ?? err);
      res.status(500).json({ error: "Handling failed" });
    }
  });

  // Stripe webhook — authoritative source of truth for payment completion.
  // Uses req.rawBody (captured by the express.json `verify` hook in
  // server/index.ts) for signature verification, since Stripe signs the
  // exact raw bytes of the request body.
  // -------------------------------------------------------------------
  app.post("/api/stripe/webhook", async (req, res) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      console.error("STRIPE_WEBHOOK_SECRET is not set; rejecting webhook");
      return res.status(500).json({ message: "Webhook not configured" });
    }
    const rawBody = req.rawBody as Buffer | undefined;
    if (!rawBody) {
      return res.status(400).json({ message: "Missing raw body" });
    }
    const signatureHeader = req.headers["stripe-signature"] as string | undefined;
    const verification = verifyStripeWebhookSignature(rawBody, signatureHeader, secret);
    if (!verification.valid) {
      console.error("Stripe webhook signature verification failed:", verification.reason);
      return res.status(400).json({ message: `Signature verification failed: ${verification.reason}` });
    }

    const event = req.body as { type: string; data: { object: any } };
    try {
      if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
        const session = event.data.object;
        if (session.payment_status === "paid") {
          const wave = await storage.getWaveByCheckoutSessionId(session.id);
          if (wave && !sessionMatchesWavePrice(session, wave)) {
            // Base price is compared with the pre-tax subtotal (amount_total
            // includes GST/HST). A mismatch needs manual review.
            console.error(`Webhook: session ${session.id} subtotal ${session.amount_subtotal} ${session.currency} does not match wave ${wave.id} price ${wave.priceCents} ${wave.currency}; not activating`);
            return res.json({ received: true });
          }
          if (wave && wave.paymentStatus !== "paid") {
            await storage.markWavePaid(wave.id, session.payment_intent ?? undefined);
          }
          if (wave) void onWavePaid(wave.id); // idempotent: sends at most once per survey
          else if (session.metadata?.movementCycleId) await movements.recordSetupPayment(session);
          else if (session.metadata?.movementTrainingId) await recordTrainingPayment(session);
        }
      }
      if (event.type === "invoice.paid") {
        const cycle = await movements.cycleForInvoice(String(event.data.object?.id));
        if (cycle) await movements.advanceCycle(cycle.id);
      }
      // checkout.session.expired / async_payment_failed: leave the wave in
      // pending_payment — the church can retry checkout or abandon it via
      // DELETE /api/waves/:id/pending.
      res.json({ received: true });
    } catch (err: any) {
      console.error("Stripe webhook handling error:", err?.message ?? err);
      res.status(500).json({ message: "Webhook handling error" });
    }
  });

  // Internal endpoint for the daily reminder sweep, triggered by a Render
  // Cron Job (see render-cron/README.md). Protected by a shared secret
  // rather than church auth, since it's not called by any browser session.
  app.post("/api/internal/run-reminder-sweep", async (req, res) => {
    const secret = process.env.INTERNAL_CRON_SECRET;
    if (!secret || req.header("x-cron-secret") !== secret) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    try {
      const result = await runReminderSweep();
      let journey: Awaited<ReturnType<typeof runJourneySweep>> | { error: string };
      try { journey = await runJourneySweep(); } catch (err: any) { journey = { error: String(err?.message ?? err) }; }
      let unusedAccounts: Awaited<ReturnType<typeof runUnusedAccountSweep>> | { error: string };
      try { unusedAccounts = await runUnusedAccountSweep(); } catch (err: any) { unusedAccounts = { error: String(err?.message ?? err) }; }
      let movementCycles: Awaited<ReturnType<typeof movements.runMovementSweep>> | { error: string };
      try { movementCycles = await movements.runMovementSweep(); } catch (err: any) { movementCycles = { error: String(err?.message ?? err) }; }
      let facilitatorPayouts: Awaited<ReturnType<typeof payouts.runPayoutSweep>> | { error: string };
      try { facilitatorPayouts = await payouts.runPayoutSweep(); } catch (err: any) { facilitatorPayouts = { error: String(err?.message ?? err) }; }
      let weeklyReports: Awaited<ReturnType<typeof weekly.sendWeeklyReports>> | { error: string };
      try { weeklyReports = await weekly.sendWeeklyReports(); } catch (err: any) { weeklyReports = { error: String(err?.message ?? err) }; }
      res.json({ ...result, journey, unusedAccounts, movementCycles, facilitatorPayouts, weeklyReports });
    } catch (err: any) {
      console.error("Reminder sweep error:", err?.message ?? err);
      res.status(500).json({ message: "Reminder sweep failed" });
    }
  });

  return httpServer;
}
