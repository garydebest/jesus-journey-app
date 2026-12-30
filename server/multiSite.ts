// ---------------------------------------------------------------------------
// Multi-site churches: campus records, codes and refunds.
// Rules shared with the browser are in shared/multiSite.ts.
// ---------------------------------------------------------------------------
import { randomUUID } from "node:crypto";
import { and, asc, count, eq, gt, isNull, or, sql } from "drizzle-orm";
import { campuses, churches, responses, surveyWaves, waveCampuses, type SurveyWave, type WaveCampus } from "@shared/schema";
import { campusEditSchema, type CampusInput } from "@shared/multiSite";
import type { z } from "zod";
import { db, uniqueWaveCode } from "./storage";
import { PRICING_TIERS } from "./pricing";
import { refundPartOfCheckout } from "./stripe";
import { campusDebriefUrl } from "./journeyConfig";

export class CampusError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Turns a new unpaid survey into a multi-site one. A campus the church has surveyed before keeps its identity. */
export async function addCampusesToWave(wave: SurveyWave, list: CampusInput[], fees: { campusCents: number; debriefCents: number }): Promise<WaveCampus[]> {
  const codes: string[] = [];
  while (codes.length < list.length) {
    const code = await uniqueWaveCode();
    if (!codes.includes(code)) codes.push(code);
  }
  return db.transaction(async (tx) => {
    await tx.update(surveyWaves).set({ multiSite: true }).where(eq(surveyWaves.id, wave.id));
    const known = await tx.select().from(campuses).where(eq(campuses.churchId, wave.churchId));
    const out: WaveCampus[] = [];
    for (const [i, c] of Array.from(list.entries())) {
      let campus = known.find((k) => k.name.toLowerCase() === c.name.toLowerCase());
      const leader = { leaderName: c.leaderName ?? campus?.leaderName ?? null, leaderEmail: c.leaderEmail ?? campus?.leaderEmail ?? null };
      if (campus) await tx.update(campuses).set(leader).where(eq(campuses.id, campus.id));
      else [campus] = await tx.insert(campuses).values({ id: randomUUID(), churchId: wave.churchId, name: c.name, ...leader }).returning();
      const [row] = await tx.insert(waveCampuses).values({
        id: randomUUID(), waveId: wave.id, campusId: campus.id, name: c.name, adults: c.adults, joinCode: codes[i], position: i,
        feeCents: fees.campusCents, debriefFeeCents: c.debrief ? fees.debriefCents : 0,
      }).returning();
      out.push(row);
    }
    return out;
  });
}

export async function getWaveCampus(waveId: string, id: string): Promise<WaveCampus | undefined> {
  const [row] = await db.select().from(waveCampuses).where(and(eq(waveCampuses.id, id), eq(waveCampuses.waveId, waveId)));
  return row;
}

export const CAMPUS_PDF_ROUTES = {
  report: "report.pdf", comments: "comments-report.pdf", wordcloud: "comments-wordcloud.pdf", review: "survey-review.pdf", facilitator: "facilitator.pdf",
} as const;
export type CampusPdfKind = keyof typeof CAMPUS_PDF_ROUTES;
export const CAMPUS_PDF_FILES: Record<CampusPdfKind, string> = {
  report: "Report.pdf", comments: "Comments-Report.pdf", wordcloud: "Comments-Wordcloud.pdf", review: "Survey-Review.pdf", facilitator: "Facilitators-Report.pdf",
};
export function campusPdfPath(c: WaveCampus, kind: CampusPdfKind): string | null {
  if (kind === "report") return c.reportPdfPath;
  if (kind === "review") return c.surveyReviewPdfPath;
  if (kind === "facilitator") return c.facilitatorPdfPath;
  return c.commentsReportPdfPath; // the wordcloud is derived from the comments report
}

export type CampusView = WaveCampus & { leaderName: string | null; leaderEmail: string | null; count: number };

/** Campuses of one survey with their leader and current (or final) response count. */
export async function listWaveCampuses(waveId: string): Promise<CampusView[]> {
  const rows = await db.select({ site: waveCampuses, leaderName: campuses.leaderName, leaderEmail: campuses.leaderEmail })
    .from(waveCampuses).innerJoin(campuses, eq(campuses.id, waveCampuses.campusId))
    .where(eq(waveCampuses.waveId, waveId)).orderBy(asc(waveCampuses.position));
  if (!rows.length) return [];
  const live = new Map((await db.select({ id: responses.campusId, n: count() }).from(responses).where(eq(responses.waveId, waveId)).groupBy(responses.campusId))
    .map((r) => [r.id, Number(r.n)]));
  return rows.map(({ site, leaderName, leaderEmail }) => ({ ...site, leaderName, leaderEmail, count: site.respondentCount ?? live.get(site.id) ?? 0 }));
}

/** Tags the booking link, so Calendly tells us which campus was booked. */
function campusBookingUrl(id: string): string | null {
  const link = campusDebriefUrl();
  if (!link) return null;
  const url = new URL(link);
  url.searchParams.set("utm_source", "jesus-journey");
  url.searchParams.set("utm_content", `campus:${id}`);
  return url.toString();
}

/** A paid campus debrief with a report and no completed call. Bookings for anything else are reported to Gary. */
const debriefPending = and(eq(surveyWaves.paymentStatus, "paid"), gt(waveCampuses.debriefFeeCents, 0), eq(waveCampuses.reportStatus, "reported"), isNull(waveCampuses.debriefCompletedAt));

/** The campus a Calendly booking is for: by link tag, or by email when exactly one campus fits. */
export async function campusForBooking(tag: string, email: string): Promise<WaveCampus | undefined> {
  const id = /^campus:(.+)$/.exec(tag.trim())?.[1];
  if (id) {
    const [row] = await db.select({ site: waveCampuses }).from(waveCampuses).innerJoin(surveyWaves, eq(surveyWaves.id, waveCampuses.waveId)).where(and(eq(waveCampuses.id, id), debriefPending));
    return row?.site;
  }
  const address = email.trim().toLowerCase();
  if (!address) return undefined;
  const rows = await db.select({ site: waveCampuses }).from(waveCampuses)
    .innerJoin(surveyWaves, eq(surveyWaves.id, waveCampuses.waveId))
    .innerJoin(campuses, eq(campuses.id, waveCampuses.campusId)).innerJoin(churches, eq(churches.id, campuses.churchId))
    .where(and(debriefPending, or(eq(sql`lower(${campuses.leaderEmail})`, address), eq(sql`lower(${churches.primaryContactEmail})`, address))));
  return rows.length === 1 ? rows[0].site : undefined;
}

/** Church dashboard view: no storage paths. Codes appear only once the survey is paid. */
export function publicCampus(c: CampusView, wave: { paymentStatus?: string | null }) {
  // The booking link is sent only for a paid campus debrief that is ready to book.
  const canBook = wave.paymentStatus === "paid" && c.debriefFeeCents > 0 && c.reportStatus === "reported" && !c.debriefBookedAt && !c.debriefCompletedAt;
  return {
    id: c.id, campusId: c.campusId, name: c.name, adults: c.adults, leaderName: c.leaderName, leaderEmail: c.leaderEmail,
    joinCode: wave.paymentStatus === "paid" ? c.joinCode : null, count: c.count,
    debriefPurchased: c.debriefFeeCents > 0, debriefBookedAt: c.debriefBookedAt, debriefCompletedAt: c.debriefCompletedAt,
    reportStatus: c.reportStatus, hasReportPdf: !!c.reportPdfPath, hasCommentsReportPdf: !!c.commentsReportPdfPath,
    refunded: !!c.refundedCents, debriefBookingUrl: canBook ? campusBookingUrl(c.id) : null,
  };
}

/** Admin view. Fees and refunds are owner-only. */
export function adminCampus(c: CampusView, wave: { paymentStatus?: string | null }, owner: boolean) {
  return {
    ...publicCampus(c, wave), hasSurveyReviewPdf: !!c.surveyReviewPdfPath, hasFacilitatorPdf: !!c.facilitatorPdfPath,
    ...(owner ? { refundDueCents: refundDue(c), refundedCents: c.refundedCents } : {}),
  };
}

/** Campus and debrief fees owed back, before tax, for a campus that finished without a report. */
export function refundDue(c: WaveCampus): number {
  if (!c.reportStatus || c.reportStatus === "reported" || c.refundedCents) return 0;
  return c.feeCents + c.debriefFeeCents;
}

/** Church edits before closing. The combined adult total follows the campuses and locks with the first response. */
export async function editWaveCampus(wave: SurveyWave, id: string, edit: z.infer<typeof campusEditSchema>): Promise<void> {
  await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(surveyWaves).where(eq(surveyWaves.id, wave.id)).for("update");
    if (!locked || locked.status === "closed") throw new CampusError(409, "This survey is closed, so its campuses can no longer change.");
    const sites = await tx.select().from(waveCampuses).where(eq(waveCampuses.waveId, wave.id));
    const site = sites.find((s) => s.id === id);
    if (!site) throw new CampusError(404, "Campus not found");
    if (edit.name && sites.some((s) => s.id !== id && s.name.toLowerCase() === edit.name!.toLowerCase())) throw new CampusError(400, "Give each campus a different name.");
    if (edit.adults !== undefined && edit.adults !== site.adults) {
      const [{ n }] = await tx.select({ n: count() }).from(responses).where(eq(responses.waveId, wave.id));
      if (Number(n) > 0) throw new CampusError(409, "Adult totals are locked once the first response arrives.");
      const total = sites.reduce((sum, s) => sum + (s.id === id ? edit.adults! : s.adults), 0);
      const tier = locked.sizeTier ? PRICING_TIERS[locked.sizeTier] : null;
      if (tier?.max != null && total > tier.max) throw new CampusError(409, `That brings your combined total to ${total}, above the ${tier.label} range you purchased. Please contact admin@jesusjourney.life to move to the right range.`);
      if (total < 16) throw new CampusError(400, "The combined number of adults must be at least 16.");
      await tx.update(surveyWaves).set({ minSampleSize: total }).where(eq(surveyWaves.id, wave.id));
    }
    if (edit.name || edit.adults !== undefined) {
      await tx.update(waveCampuses).set({ ...(edit.name ? { name: edit.name } : {}), ...(edit.adults !== undefined ? { adults: edit.adults } : {}) }).where(eq(waveCampuses.id, id));
    }
    if (edit.name || "leaderName" in edit || "leaderEmail" in edit) {
      await tx.update(campuses).set({
        ...(edit.name ? { name: edit.name } : {}),
        ...("leaderName" in edit ? { leaderName: edit.leaderName ?? null } : {}),
        ...("leaderEmail" in edit ? { leaderEmail: edit.leaderEmail ?? null } : {}),
      }).where(eq(campuses.id, site.campusId));
    }
  });
}

export async function updateCampusDebrief(id: string, data: { debriefBookedAt?: string | null; debriefCompletedAt?: Date | null }): Promise<void> {
  if (Object.keys(data).length) await db.update(waveCampuses).set(data).where(eq(waveCampuses.id, id));
}

/** Returns a campus's fees through Stripe. Claimed first, and idempotent at Stripe, so it can never be paid twice. */
export async function refundCampus(wave: SurveyWave, id: string): Promise<{ amountCents: number; currency: string }> {
  const site = await getWaveCampus(wave.id, id);
  if (!site) throw new CampusError(404, "Campus not found");
  const due = refundDue(site);
  if (!due) throw new CampusError(409, "No refund is due for this campus.");
  if (!wave.stripeCheckoutSessionId || wave.paymentStatus !== "paid") throw new CampusError(409, "This survey was not paid by card, so the refund has to be made another way.");
  const claimed = await db.update(waveCampuses).set({ refundId: "pending" }).where(and(eq(waveCampuses.id, id), isNull(waveCampuses.refundId))).returning();
  if (!claimed.length) throw new CampusError(409, "A refund for this campus is already in progress.");
  try {
    const refund = await refundPartOfCheckout({
      sessionId: wave.stripeCheckoutSessionId, beforeTaxCents: due, idempotencyKey: `campus-refund-${id}`,
      metadata: { waveId: wave.id, waveCampusId: id, reason: site.reportStatus! },
    });
    await db.update(waveCampuses).set({ refundId: refund.id, refundedCents: refund.amountCents }).where(eq(waveCampuses.id, id));
    return { amountCents: refund.amountCents, currency: wave.currency };
  } catch (err: any) {
    await db.update(waveCampuses).set({ refundId: null }).where(and(eq(waveCampuses.id, id), sql`${waveCampuses.refundedCents} IS NULL`));
    console.error("[campus-refund] failed:", err?.message ?? err);
    throw new CampusError(502, "Stripe could not make this refund, and nothing was recorded. Please try again, or make the refund in Stripe.");
  }
}
