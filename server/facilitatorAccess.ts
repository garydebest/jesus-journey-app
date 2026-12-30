// ---------------------------------------------------------------------------
// Owner and Facilitator access to the admin area.
//
// - Owner: everything.
// - Facilitator (stored as role 'admin'): only the churches assigned to them,
//   and only the actions listed below. Anything not listed is refused, so a new
//   admin route stays owner-only until it is deliberately added here.
// - The rule runs on the server for every /api/admin request that follows
//   sign-in and account routes. Hiding a button is never the protection.
// - An unassigned church answers "not found", so its existence isn't revealed.
// ---------------------------------------------------------------------------

import type { Request, Response, NextFunction } from "express";
import type { AdminIdentity, AdminRequest } from "./auth";
import { storage } from "./storage";

/** Null is a legacy shared-password session, which counts as owner until it is retired. */
export function isOwner(admin: AdminIdentity | null | undefined): boolean {
  return admin === null || admin?.role === "owner";
}

export function canAccessChurch(admin: AdminIdentity | null | undefined, church: { assignedAdminId?: string | null }): boolean {
  if (isOwner(admin)) return true;
  return !!admin && church.assignedAdminId === admin.id;
}

const REPORT_PATHS = [
  "report", "report.pdf", "comments-report.pdf", "comments-wordcloud.pdf", "debriefing", "debriefing.pdf",
  "survey-review.pdf", "facilitator.pdf", "leaders-review.pdf", "leaders-facilitator.pdf",
];
/** What a facilitator may do on an assigned church's survey: "METHOD path". */
const FACILITATOR_WAVE_ACTIONS = new Set([
  ...REPORT_PATHS.map((p) => `GET ${p}`),
  "PATCH journey",
  "GET emails", "POST emails/resend",
  "GET followup", "PUT followup", "POST followup/draft", "POST followup/send",
  "POST core-leaders/generate",
]);
/** Campus reports and debrief dates on an assigned multi-site church's survey. */
const FACILITATOR_CAMPUS_ACTIONS = /^(GET campuses\/[^/]+\/(report|comments-report|comments-wordcloud|survey-review|facilitator)\.pdf|PATCH campuses\/[^/]+\/debrief)$/;
/** Lists that filter their own results by assignment. */
// The weekly list also checks each Done against the same assignment (server/weeklyReport.ts).
const FACILITATOR_LISTS = new Set(["GET churches", "GET overview", "GET weekly", "POST weekly/done"]);

export async function limitFacilitators(req: Request, res: Response, next: NextFunction) {
  const admin = (req as AdminRequest).admin;
  if (isOwner(admin)) return next();
  const method = req.method === "HEAD" ? "GET" : req.method;
  const path = req.path.replace(/^\/+|\/+$/g, "");
  if (FACILITATOR_LISTS.has(`${method} ${path}`)) return next();
  const match = /^waves\/([^/]+)\/(.+)$/.exec(path);
  if (!match || !(FACILITATOR_WAVE_ACTIONS.has(`${method} ${match[2]}`) || FACILITATOR_CAMPUS_ACTIONS.test(`${method} ${match[2]}`))) {
    return res.status(403).json({ message: "Only the account owner can do this." });
  }
  try {
    const wave = await storage.getWaveById(decodeURIComponent(match[1]));
    const church = wave ? await storage.getChurchById(wave.churchId) : undefined;
    if (!church || !canAccessChurch(admin, church)) return res.status(404).json({ message: "Survey not found" });
    next();
  } catch (err: any) {
    console.error("[facilitator-access] check failed:", err?.message ?? err);
    res.status(503).json({ message: "The access check is temporarily unavailable. Please try again." });
  }
}

/** Survey fields a facilitator needs. Prices, payment details and internal notes are left out. */
export function facilitatorWave<T extends Record<string, any>>(wave: T) {
  if (!wave) return wave;
  const pick = [
    "id", "churchId", "label", "joinCode", "status", "paymentStatus", "minSampleSize", "opensAt", "closesAt", "closedAt",
    "createdAt", "orientationBookedAt", "orientationCompletedAt", "activatedAt", "debriefBookedAt", "debriefCompletedAt",
    "coreLeadersEnabled", "leaderJoinCode", "multiSite",
  ];
  return Object.fromEntries(pick.filter((k) => k in wave).map((k) => [k, wave[k]]));
}
