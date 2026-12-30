import { randomUUID } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { db } from "./storage";
import { aggregateSnapshots, churches, debriefingReports, respondents, responses, surveyWaves, waveCampuses, requiredResponsesForClose, type InsertResponse } from "@shared/schema";
import { acceptsResponses, isDemoChurch } from "@shared/surveyAccess";
import { RESPONSE_LIMIT_MESSAGE, responseLimitForWave } from "./pricing";
import { computeWaveAggregate } from "@shared/aggregate";
import { campusReportRows, chooseReportedCampuses } from "@shared/multiSite";
import { buildDebriefingReport } from "@shared/debriefing/engine";
import { generateChurchReportPdf } from "./pdfReport";
import { generateDebriefingReportPdf } from "./debriefingPdf";
import { countInMovement } from "./movements";
import { generateSurveyReviewPdfs } from "./surveyReviewPdf";

export class SurveyCloseError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

const reportFailureMessage = "The reports could not all be generated and safely saved. No responses have been deleted and your survey remains open. Please try again, or contact support if the problem continues.";
const renderers = { church: generateChurchReportPdf, debrief: generateDebriefingReportPdf, surveyReview: generateSurveyReviewPdfs };

/**
 * The wave lock serializes closing with response submission across processes.
 * All report metadata, closure and raw-response deletion commit together.
 * A render/upload/read-back/database failure rolls back everything in the DB.
 * Uploaded files may remain after rollback and are safely overwritten on retry.
 */
export async function closeSurvey(waveId: string, force = false, reports = renderers) {
  try {
    return await db.transaction(async (tx) => {
      const [wave] = await tx.select().from(surveyWaves).where(eq(surveyWaves.id, waveId)).for("update");
      if (!wave) throw new SurveyCloseError(404, "Wave not found");
      if (isDemoChurch(wave.churchId)) throw new SurveyCloseError(403, "The shared demo is read-only.");
      if (wave.status === "closed") throw new SurveyCloseError(409, "This survey wave is already closed");
      if (!acceptsResponses(wave)) throw new SurveyCloseError(403, "Payment and start-date confirmation are required before closing.");
      const rows = await tx.select().from(responses).where(eq(responses.waveId, waveId));
      const minimum = force ? 1 : requiredResponsesForClose(wave.minSampleSize);
      if (rows.length < minimum) throw new SurveyCloseError(400, `This survey needs at least ${minimum} responses before it can be closed. You currently have ${rows.length}.`);
      const [church] = await tx.select().from(churches).where(eq(churches.id, wave.churchId));
      const summary = computeWaveAggregate(rows);
      // Multi-site: decide which campuses can safely receive their own report.
      const sites = wave.multiSite ? await tx.select().from(waveCampuses).where(eq(waveCampuses.waveId, waveId)).orderBy(waveCampuses.position) : [];
      const siteCount = (id: string) => rows.filter(row => row.campusId === id).length;
      const siteStatus = chooseReportedCampuses(sites.map(s => ({ id: s.id, count: siteCount(s.id) })));
      const reportedSites = sites.filter(s => siteStatus.get(s.id) === "reported");
      const pdf = await reports.church({
        waveId, churchName: church?.name ?? "Your Church", waveLabel: wave.label,
        waveCreatedAt: wave.createdAt, rows,
      });
      const hasComments = rows.some(row => row.commentText?.trim());
      if (!pdf.ok || !pdf.storageKey || (hasComments && !pdf.commentsStorageKey)) {
        throw new Error(pdf.error ?? "A required church or comments PDF was not saved");
      }
      const debrief = buildDebriefingReport({
        waveId, churchId: wave.churchId, churchName: church?.name ?? "Your Church",
        waveLabel: wave.label, rows,
      });
      const debriefPdf = await reports.debrief(waveId, debrief);
      if (!debriefPdf.ok || !debriefPdf.storageKey) throw new Error(debriefPdf.error ?? "Debriefing PDF was not saved");
      const review = await reports.surveyReview({ waveId, churchName: church?.name ?? "Your Church", rows,
        // The leaders-and-congregation section is added only when this survey ran a Core Leaders round.
        leadersComparison: wave.coreLeadersEnabled === true,
        campusProfiles: reportedSites.map(s => ({ id: s.id, name: s.name })) });
      if (!review.ok || !review.surveyReviewKey || !review.facilitatorKey) throw new Error(review.error ?? "Survey Review PDFs were not saved");

      const siteRows = campusReportRows(rows, reportedSites.map(s => s.id));
      const siteResults = new Map<string, Partial<typeof waveCampuses.$inferInsert>>();
      const waiting = [...reportedSites];
      const renderSites = async () => {
        for (let site = waiting.shift(); site; site = waiting.shift()) {
          const own = siteRows.get(site.id)!;
          const siteName = `${church?.name ?? "Your Church"}, ${site.name}`;
          const key = `${waveId}-campus-${site.id}`;
          const sitePdf = await reports.church({ waveId: key, churchName: siteName, waveLabel: wave.label, waveCreatedAt: wave.createdAt, rows: own });
          if (!sitePdf.ok || !sitePdf.storageKey || (own.some(row => row.commentText?.trim()) && !sitePdf.commentsStorageKey)) {
            throw new Error(sitePdf.error ?? "A campus report was not saved");
          }
          const siteReview = await reports.surveyReview({ waveId: key, churchName: siteName, rows: own });
          if (!siteReview.ok || !siteReview.surveyReviewKey || !siteReview.facilitatorKey) throw new Error(siteReview.error ?? "Campus review PDFs were not saved");
          siteResults.set(site.id, {
            reportPdfPath: sitePdf.storageKey, commentsReportPdfPath: sitePdf.commentsStorageKey ?? null,
            surveyReviewPdfPath: siteReview.surveyReviewKey, facilitatorPdfPath: siteReview.facilitatorKey,
            summaryJson: JSON.stringify(computeWaveAggregate(own)),
          });
        }
      };
      // Two at a time. Wait for both before rolling back so no renderer outlives the transaction.
      const rendered = await Promise.allSettled([renderSites(), renderSites()]);
      for (const r of rendered) if (r.status === "rejected") throw r.reason;

      // Movement churches: add this church's counts to the movement's running total.
      await countInMovement(tx, waveId, wave.churchId, church?.name ?? "", rows);

      // No snapshot is exposed before every required PDF is saved and verified.
      const [snapshot] = await tx.insert(aggregateSnapshots).values({
        id: randomUUID(), waveId, churchId: wave.churchId,
        respondentCount: summary.respondentCount, summaryJson: JSON.stringify(summary),
        reportPdfPath: pdf.storageKey, commentsReportPdfPath: pdf.commentsStorageKey ?? null,
      }).returning();
      await tx.insert(debriefingReports).values({
        id: randomUUID(), waveId, churchId: wave.churchId,
        respondentCount: debrief.respondentCount, reportJson: JSON.stringify(debrief),
        reportPdfPath: debriefPdf.storageKey,
        surveyReviewPdfPath: review.surveyReviewKey, facilitatorPdfPath: review.facilitatorKey,
        surveyReviewJson: review.summaryJson ?? null,
      });
      for (const site of sites) {
        await tx.update(waveCampuses).set({
          reportStatus: siteStatus.get(site.id), respondentCount: siteCount(site.id), ...siteResults.get(site.id),
        }).where(eq(waveCampuses.id, site.id));
      }
      const now = new Date().toISOString();
      const [closed] = await tx.update(surveyWaves).set({
        status: "closed", closedAt: now, reportGeneratedAt: now,
      }).where(eq(surveyWaves.id, waveId)).returning();
      await tx.delete(responses).where(eq(responses.waveId, waveId));
      return { wave: closed, snapshot };
    });
  } catch (error) {
    if (error instanceof SurveyCloseError) throw error;
    console.error("Survey close aborted; responses retained", waveId, error);
    throw new SurveyCloseError(503, reportFailureMessage, "REPORTS_NOT_SAVED");
  }
}

/**
 * Check status under the wave lock used by closeSurvey, then save atomically.
 * The row lock is exclusive so concurrent submissions are counted one at a
 * time and the purchased tier's response limit cannot be overshot.
 */
export async function saveChurchResponse(waveId: string, data: Omit<InsertResponse, "respondentId" | "waveId">) {
  return db.transaction(async tx => {
    const [wave] = await tx.select().from(surveyWaves).where(eq(surveyWaves.id, waveId)).for("update");
    if (!wave || wave.status === "closed") throw new SurveyCloseError(410, "This survey is now closed");
    if (isDemoChurch(wave.churchId) || !acceptsResponses(wave)) throw new SurveyCloseError(403, "This survey is not accepting responses.");
    // The leader code stops working the moment the Core Leaders round is switched off.
    if (data.isCoreLeader && !wave.coreLeadersEnabled) throw new SurveyCloseError(404, "No survey found with that code");
    // Every answer in a multi-site survey belongs to one of its campuses.
    if (wave.multiSite || data.campusId) {
      const [campus] = data.campusId ? await tx.select().from(waveCampuses).where(eq(waveCampuses.id, data.campusId)) : [];
      if (!wave.multiSite || campus?.waveId !== waveId) throw new SurveyCloseError(404, "No survey found with that code");
    }
    // Leader responses count toward the purchased limit like any other response.
    const limit = responseLimitForWave(wave);
    if (limit !== null) {
      const [{ n }] = await tx.select({ n: count() }).from(responses).where(eq(responses.waveId, waveId));
      if (Number(n) >= limit) throw new SurveyCloseError(409, RESPONSE_LIMIT_MESSAGE, "RESPONSE_LIMIT_REACHED");
    }
    const id = randomUUID();
    await tx.insert(respondents).values({ id, entryMode: "church_group", waveId });
    const [response] = await tx.insert(responses).values({ ...data, respondentId: id, waveId }).returning();
    return response;
  });
}
