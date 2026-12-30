import { sql } from "drizzle-orm";
import { pgTable, text, integer, timestamp, boolean, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { calendarDate } from "./surveyAccess";

// ---------------------------------------------------------------------------
// Churches — self-serve accounts for primary contacts
// ---------------------------------------------------------------------------
export const churches = pgTable("churches", {
  id: text("id").primaryKey(), // uuid
  name: text("name").notNull(),
  communityCode: text("community_code").notNull().unique(), // legacy account reference, NOT a participant join code
  primaryContactName: text("primary_contact_name").notNull(),
  primaryContactEmail: text("primary_contact_email").notNull().unique(),
  primaryContactPhone: text("primary_contact_phone"),
  passwordHash: text("password_hash").notNull(),
  region: text("region"),
  surveyPlanJson: text("survey_plan_json"), // optional, provisional next-survey plan; never an activation
  // Phase 1 client-journey contacts. The primary contact remains the account
  // owner; these are optional operational recipients.
  surveyCoordinatorName: text("survey_coordinator_name"),
  surveyCoordinatorEmail: text("survey_coordinator_email"),
  leadPastorName: text("lead_pastor_name"),
  leadPastorEmail: text("lead_pastor_email"),
  // Lead pastor is copied on report/debrief emails only when selected.
  leadPastorReceivesResults: boolean("lead_pastor_receives_results").notNull().default(false),
  growthPlanInterestAt: timestamp("growth_plan_interest_at", { withTimezone: true }),
  emailOptInGrowthPlan: boolean("email_opt_in_growth_plan").notNull().default(false),
  // Unused-account cleanup: accounts that never purchased a survey are deleted
  // after six months without a sign-in, with a notice 14 days before.
  lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
  unusedWarningSentAt: timestamp("unused_warning_sent_at", { withTimezone: true }),
  // Facilitator (an admin_users id) responsible for this church. Null = unassigned.
  assignedAdminId: text("assigned_admin_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
});

export const insertChurchSchema = createInsertSchema(churches, {
  primaryContactEmail: z.string().email(),
}).pick({ name: true, primaryContactName: true, primaryContactEmail: true, primaryContactPhone: true, region: true });

export type InsertChurch = z.infer<typeof insertChurchSchema>;
export type Church = typeof churches.$inferSelect;

// Editable subset for the church settings page — contact info only, never
// the join code, id, or password (password changes get their own flow).
export const updateChurchContactSchema = z.object({
  name: z.string().min(1).optional(),
  primaryContactName: z.string().min(1).optional(),
  primaryContactEmail: z.string().email().optional(),
  primaryContactPhone: z.string().optional(),
  region: z.string().optional(),
  surveyCoordinatorName: z.string().trim().max(200).optional(),
  surveyCoordinatorEmail: z.string().trim().email().or(z.literal("")).optional(),
  leadPastorName: z.string().trim().max(200).optional(),
  leadPastorEmail: z.string().trim().email().or(z.literal("")).optional(),
  leadPastorReceivesResults: z.boolean().optional(),
});

export type UpdateChurchContact = z.infer<typeof updateChurchContactSchema>;

// ---------------------------------------------------------------------------
// Survey waves — one per church survey period
// ---------------------------------------------------------------------------
export const WAVE_STATUSES = ["pending_payment", "not_started", "prep", "live", "closing_soon", "closed"] as const;
export type WaveStatus = (typeof WAVE_STATUSES)[number];

// Church size tiers used for pricing. Dollar amounts live in server/pricing.ts
// (not the schema) so they can be edited without a migration.
// Standard Plan ranges (adults 16+), approved October 6, 2026. Earlier waves may
// still carry the retired placeholder keys small/medium/large/extra_large.
export const SIZE_TIERS = ["upto_200", "r201_400", "r401_700", "r701_1200", "r1201_1500", "over_1500"] as const;
export type SizeTier = (typeof SIZE_TIERS)[number];

export const PAYMENT_STATUSES = ["unpaid", "paid", "refunded"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const surveyWaves = pgTable("survey_waves", {
  id: text("id").primaryKey(), // uuid
  churchId: text("church_id").notNull().references(() => churches.id),
  label: text("label").notNull(), // e.g. "Fall 2026 Survey"
  joinCode: text("join_code").notNull().unique(), // short code respondents use to join, e.g. "4821"
  opensAt: text("opens_at"),
  closesAt: text("closes_at"),
  // Church's total number of adults (16+) in their congregation/group, entered before the
  // survey opens. The survey can only be closed and reports generated once actual responses
  // reach 50% of this number (see requiredResponsesForClose in server/routes.ts).
  // Column name kept as min_sample_size to avoid a migration; semantics changed from "exact
  // minimum responses" to "total adult count used as the 50% gating base".
  minSampleSize: integer("min_sample_size").notNull().default(16),
  status: text("status", { enum: WAVE_STATUSES }).notNull().default("not_started"),
  closedAt: text("closed_at"),
  reportGeneratedAt: text("report_generated_at"),
  sizeTier: text("size_tier", { enum: SIZE_TIERS }),
  paymentStatus: text("payment_status", { enum: PAYMENT_STATUSES }).notNull().default("unpaid"),
  priceCents: integer("price_cents"), // snapshot of the tier price at purchase time
  currency: text("currency").notNull().default("usd"), // ISO currency code the price/checkout was in (cad/usd/gbp/eur), snapshot at purchase time
  stripeCheckoutSessionId: text("stripe_checkout_session_id"),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  paidAt: text("paid_at"),
  // Phase 1 client journey. Each purchased survey has its own required
  // orientation and facilitated results debrief. Booking is informational;
  // only orientationCompletedAt (set by an admin/facilitator) unlocks activation.
  orientationBookedAt: text("orientation_booked_at"), // YYYY-MM-DD appointment date, manual in Phase 1
  orientationCompletedAt: timestamp("orientation_completed_at", { withTimezone: true }),
  activatedAt: timestamp("activated_at", { withTimezone: true }),
  debriefBookedAt: text("debrief_booked_at"), // YYYY-MM-DD appointment date, manual in Phase 1
  debriefCompletedAt: timestamp("debrief_completed_at", { withTimezone: true }),
  // Admin-entered surveys (November 2026). Null on self-serve purchases.
  // pricingSource "admin_custom" = an administrator set the price by hand.
  // paymentMethod: "stripe" (church pays by card through the payment link),
  // "offline" (paid outside Stripe, e.g. e-transfer or cheque) or "complimentary".
  pricingSource: text("pricing_source"),
  paymentMethod: text("payment_method"),
  adminNote: text("admin_note"), // internal reason for the custom price; never shown to the church
  paymentLinkToken: text("payment_link_token").unique(), // stable /pay/<token> link for admin-entered Stripe surveys
  // Owner-set response limit (November 2026). null = the purchased tier's
  // limit; 0 = no limit; a positive number = that many responses. Can change
  // at any time before closing; checked live on every join and save.
  responseLimitOverride: integer("response_limit_override"),
  // Multi-site church (December 2026): participants use a campus code from
  // wave_campuses, and this survey's own joinCode never accepts answers.
  multiSite: boolean("multi_site").notNull().default(false),
  // Core Leaders Review (November 2026). Owner switches it on per survey; the
  // survey then gets a second join code for core leaders, whose responses can be
  // reviewed on their own before the whole church is invited. The leaders'
  // answers stay in the survey and are part of the final reports.
  coreLeadersEnabled: boolean("core_leaders_enabled").notNull().default(false),
  leaderJoinCode: text("leader_join_code").unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("survey_waves_church_id_idx").on(t.churchId)]);

export const insertWaveSchema = createInsertSchema(surveyWaves, {
  label: z.string().trim().min(1).max(200),
  opensAt: calendarDate.nullish(),
  closesAt: calendarDate.nullish(),
  // The server derives the tier from minSampleSize; any client value is ignored.
  sizeTier: z.enum(SIZE_TIERS).optional(),
  minSampleSize: z.number().int().min(16, "Total number of adults must be at least 16.").max(1000000),
}).pick({
  label: true,
  minSampleSize: true,
  opensAt: true,
  closesAt: true,
  sizeTier: true,
}).refine((data) => !data.opensAt || !data.closesAt || data.closesAt >= data.opensAt, "Closing date cannot precede start date.");

// Actual response threshold required before a wave can be closed and reports generated:
// 50% of the church's total number of adults, rounded up.
export function requiredResponsesForClose(declaredTotal: number): number {
  return Math.ceil(declaredTotal * 0.5);
}

export type InsertWave = z.infer<typeof insertWaveSchema>;

// Administrator-entered church survey with a hand-set price.
export const MANUAL_PAYMENT_METHODS = ["stripe", "offline", "complimentary"] as const;
export type ManualPaymentMethod = (typeof MANUAL_PAYMENT_METHODS)[number];
export const MANUAL_CURRENCIES = ["cad", "usd", "gbp", "eur"] as const;

export const adminManualSurveySchema = z.object({
  churchId: z.string().trim().min(1).optional(),
  newChurch: z.object({
    name: z.string().trim().min(1, "Enter the church name.").max(200),
    primaryContactName: z.string().trim().min(1, "Enter the primary contact's name.").max(200),
    primaryContactEmail: z.string().trim().email("Enter a valid contact email."),
    primaryContactPhone: z.string().trim().max(50).optional(),
    region: z.string().trim().max(100).optional(),
  }).optional(),
  label: z.string().trim().min(1, "Enter a survey name.").max(200),
  minSampleSize: z.number().int().min(16, "Total number of adults must be at least 16.").max(1000000),
  // Pre-tax amount in whole currency units, up to two decimals (e.g. 350 or 349.50).
  price: z.number().min(0).max(100000).refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, "Use at most two decimal places."),
  currency: z.enum(MANUAL_CURRENCIES),
  paymentMethod: z.enum(MANUAL_PAYMENT_METHODS),
  adminNote: z.string().trim().max(1000).optional(),
  emailChurch: z.boolean().default(true),
}).superRefine((d, ctx) => {
  if (!!d.churchId === !!d.newChurch) ctx.addIssue({ code: "custom", message: "Choose an existing church or enter a new one.", path: ["churchId"] });
  if (d.paymentMethod === "complimentary" && d.price !== 0) ctx.addIssue({ code: "custom", message: "A complimentary survey has a price of 0.", path: ["price"] });
  if (d.paymentMethod !== "complimentary" && d.price < 1) ctx.addIssue({ code: "custom", message: "Enter a price of at least 1.00, or choose Complimentary.", path: ["price"] });
});
export type AdminManualSurvey = z.infer<typeof adminManualSurveySchema>;
export type SurveyWave = typeof surveyWaves.$inferSelect;

// ---------------------------------------------------------------------------
// Respondents — anonymous, either standalone individual or tied to a wave
// ---------------------------------------------------------------------------
export const ENTRY_MODES = ["individual_no_retention", "church_group"] as const;
export type EntryMode = (typeof ENTRY_MODES)[number];

export const respondents = pgTable("respondents", {
  id: text("id").primaryKey(), // uuid
  waveId: text("wave_id").references(() => surveyWaves.id),
  entryMode: text("entry_mode", { enum: ENTRY_MODES }).notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("respondents_wave_id_idx").on(t.waveId)]);

export type Respondent = typeof respondents.$inferSelect;

// ---------------------------------------------------------------------------
// Responses — raw per-respondent answers (church_group rows are purge-eligible
// after report generation; individual mode never persists a row at all)
// ---------------------------------------------------------------------------
const ITEM_CODES = [
  "b1","b2","b3","b4","b5","b6","b7","b8","b9",
  "k1","k2","k3","k4","k5","k6","k7","k8","k9",
  "a1","a2","a3","a4","a5","a6","a7","a8","a9",
  "l1","l2","l3","l4","l5","l6","l7","l8","l9",
  "p1","p2","p3","p4","p5","p6","p7","p8","p9",
  "c1","c2","c3","c4","c5","c6","c7","c8","c9",
  "t1","t2","t3","t4","t5","t6","t7","t8","t9",
] as const;

const itemColumns = Object.fromEntries(
  ITEM_CODES.map((code) => [code, integer(code)]),
) as Record<(typeof ITEM_CODES)[number], ReturnType<typeof integer>>;

export const responses = pgTable("responses", {
  respondentId: text("respondent_id").primaryKey().references(() => respondents.id),
  waveId: text("wave_id").references(() => surveyWaves.id),
  ...itemColumns,
  journeyPre: integer("journey_pre"), // Q1 pre-survey
  journeyPost: integer("journey_post"), // Q9 post-survey — feeds church report maturity profile
  spiritualChange: integer("spiritual_change"), // Q10
  gender: text("gender"),
  ageGroup: text("age_group"),
  relationshipStatus: text("relationship_status"),
  attendanceFrequency: text("attendance_frequency"),
  tenure: text("tenure"),
  smallGroupFrequency: text("small_group_frequency"),
  volunteerFrequency: text("volunteer_frequency"),
  childrenInHousehold: text("children_in_household"), // JSON-encoded string array
  raceEthnicity: text("race_ethnicity"), // new: JSON stable-ID array; legacy: single display label
  commentText: text("comment_text"), // church mode only, never shown per-respondent
  isCoreLeader: boolean("is_core_leader").notNull().default(false), // came in through the leader code; purged with the row at close
  campusId: text("campus_id"), // wave_campuses.id for a multi-site survey; purged with the row at close
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("responses_wave_id_idx").on(t.waveId)]);

export type InsertResponse = typeof responses.$inferInsert;
export type ResponseRow = typeof responses.$inferSelect;
export { ITEM_CODES };

// ---------------------------------------------------------------------------
// Aggregate snapshots — durable per-wave summary numbers, kept forever even
// after raw responses are purged, for historical comparison across waves.
// ---------------------------------------------------------------------------
export const aggregateSnapshots = pgTable("aggregate_snapshots", {
  id: text("id").primaryKey(), // uuid
  waveId: text("wave_id").notNull().unique().references(() => surveyWaves.id),
  churchId: text("church_id").notNull().references(() => churches.id),
  respondentCount: integer("respondent_count").notNull(),
  summaryJson: text("summary_json").notNull(), // pathway/goal averages, maturity distribution, demographics
  reportPdfPath: text("report_pdf_path"), // Supabase Storage object key in the "church-reports" bucket (e.g. "<waveId>.pdf"), if generated
  commentsReportPdfPath: text("comments_report_pdf_path"), // Supabase Storage object key for the separate Comments Report PDF (e.g. "<waveId>-comments.pdf"), null if the wave had no written comments
  generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("aggregate_snapshots_church_id_idx").on(t.churchId)]);

export type AggregateSnapshot = typeof aggregateSnapshots.$inferSelect;
export type InsertAggregateSnapshot = typeof aggregateSnapshots.$inferInsert;

// ---------------------------------------------------------------------------
// Survey Action Plan — per-wave calendarized timeline. Base dates for every
// phase are computed on the fly from the wave's opensAt/closesAt (see
// shared/timeline.ts) so most phases never need a database row at all. A row
// only exists here once a church manually nudges a phase's date away from
// its calculated default, or once a reminder email has been sent for it —
// this table is the "diff" against the calculated plan, not the plan itself.
// ---------------------------------------------------------------------------
export const surveyTimelinePhases = pgTable("survey_timeline_phases", {
  id: text("id").primaryKey(), // uuid
  waveId: text("wave_id").notNull().references(() => surveyWaves.id),
  phaseKey: text("phase_key").notNull(), // matches TimelinePhaseDef.key in shared/timeline.ts
  // Manual override date (YYYY-MM-DD). Null means "use the calculated default".
  overrideDate: text("override_date"),
  reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`now()`),
});

export type SurveyTimelinePhase = typeof surveyTimelinePhases.$inferSelect;
export type InsertSurveyTimelinePhase = typeof surveyTimelinePhases.$inferInsert;

// ---------------------------------------------------------------------------
// Debriefing Reports — admin-only analytical companion to the church report.
// Generated once per wave, in the same close-wave request as the church
// report, from the same raw response rows, BEFORE those rows are purged.
// Additive only: no existing table's shape changes. One row per wave
// (idempotent — a re-close overwrites, never duplicates).
// ---------------------------------------------------------------------------
export const debriefingReports = pgTable("debriefing_reports", {
  id: text("id").primaryKey(), // uuid
  waveId: text("wave_id").notNull().unique().references(() => surveyWaves.id),
  churchId: text("church_id").notNull().references(() => churches.id),
  respondentCount: integer("respondent_count").notNull(),
  reportJson: text("report_json").notNull(), // full structured DebriefingReport (see shared/debriefing/types.ts)
  reportPdfPath: text("report_pdf_path"), // Supabase Storage object key in the "church-reports" bucket (e.g. "<waveId>-debrief.pdf")
  // Survey Review (church-facing, emailed when the debrief is booked) and the Facilitator's Report that
  // replaces the older debriefing PDF. Both are rendered from raw rows at close; the JSON is aggregate only.
  surveyReviewPdfPath: text("survey_review_pdf_path"),
  facilitatorPdfPath: text("facilitator_pdf_path"),
  surveyReviewJson: text("survey_review_json"),
  generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("debriefing_reports_church_id_idx").on(t.churchId)]);

export type DebriefingReportRow = typeof debriefingReports.$inferSelect;
export type InsertDebriefingReportRow = typeof debriefingReports.$inferInsert;

// ---------------------------------------------------------------------------
// Core Leaders Review — preliminary Survey Review of the leader-code responses,
// generated by an administrator while the survey is still open. Aggregate only;
// regenerating overwrites the one row per wave.
// ---------------------------------------------------------------------------
export const CORE_LEADERS_MINIMUM = 30; // Gary, Nov 25 2026: offered only with at least 30 leader responses

export const leaderReviews = pgTable("leader_reviews", {
  id: text("id").primaryKey(),
  waveId: text("wave_id").notNull().unique().references(() => surveyWaves.id),
  churchId: text("church_id").notNull().references(() => churches.id),
  respondentCount: integer("respondent_count").notNull(),
  reviewPdfPath: text("review_pdf_path").notNull(),
  facilitatorPdfPath: text("facilitator_pdf_path").notNull(),
  summaryJson: text("summary_json"),
  generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("leader_reviews_church_id_idx").on(t.churchId)]);
export type LeaderReviewRow = typeof leaderReviews.$inferSelect;

// ---------------------------------------------------------------------------
// Multi-site churches (December 2026). `campuses` is a campus's permanent
// identity, reused by later surveys; `wave_campuses` is that campus's part in
// one survey: its code, fees and, after closing, its own saved reports.
// ---------------------------------------------------------------------------
export const campuses = pgTable("campuses", {
  id: text("id").primaryKey(),
  churchId: text("church_id").notNull().references(() => churches.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  leaderName: text("leader_name"),
  leaderEmail: text("leader_email"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("campuses_church_id_idx").on(t.churchId)]);
export type Campus = typeof campuses.$inferSelect;

export const waveCampuses = pgTable("wave_campuses", {
  id: text("id").primaryKey(),
  waveId: text("wave_id").notNull().references(() => surveyWaves.id, { onDelete: "cascade" }),
  campusId: text("campus_id").notNull().references(() => campuses.id),
  name: text("name").notNull(), // the campus's name for this survey
  adults: integer("adults").notNull(),
  joinCode: text("join_code").notNull().unique(),
  position: integer("position").notNull().default(0),
  feeCents: integer("fee_cents").notNull().default(0),
  debriefFeeCents: integer("debrief_fee_cents").notNull().default(0), // 0 = no campus debrief bought
  // Set when the survey closes: reported, below_minimum or withheld.
  reportStatus: text("report_status"),
  respondentCount: integer("respondent_count"),
  reportPdfPath: text("report_pdf_path"),
  commentsReportPdfPath: text("comments_report_pdf_path"),
  surveyReviewPdfPath: text("survey_review_pdf_path"),
  facilitatorPdfPath: text("facilitator_pdf_path"),
  summaryJson: text("summary_json"),
  debriefBookedAt: text("debrief_booked_at"), // YYYY-MM-DD
  debriefCompletedAt: timestamp("debrief_completed_at", { withTimezone: true }),
  refundId: text("refund_id"), // Stripe refund, or "pending" while one is being made
  refundedCents: integer("refunded_cents"), // includes tax
}, (t) => [index("wave_campuses_wave_id_idx").on(t.waveId)]);
export type WaveCampus = typeof waveCampuses.$inferSelect;

// ---------------------------------------------------------------------------
// Legacy snapshots — historical pre-2026 survey results (e.g. the 2017 SJI
// Jesus Journey PDF reports) entered as summary-only baselines for churches
// that never ran a real survey_waves-backed wave through this app. There is
// no raw per-respondent data for these — only the rollup percentages that
// were printed in the original PDF report. This is a DIFFERENT shape than
// aggregateSnapshots on purpose:
//   - references churches directly, not surveyWaves (no join code, no
//     payment, no pending/live/closed lifecycle — the survey already
//     happened, on paper, years ago)
//   - every pathway/goal figure is NULLABLE. Source PDFs sometimes had
//     chart-rendering corruption for a subset of pathways/goals (values
//     rendered as impossible numbers like "1,411" instead of a percent) and
//     no clean replacement existed for that section. Per the "store only
//     what the PDF shows" rule, corrupted or missing sections are stored as
//     null, never fabricated or back-filled — the UI must render "not
//     available in source report" rather than a fake 0 or computed score.
//   - respondentCount is a printed n, not a live purge-eligible count.
// One row per historical church/survey-date pair (a church could in theory
// have more than one legacy PDF from different years).
// ---------------------------------------------------------------------------

// One entry per of the 16 named pathways; `pct` null = not available/corrupted in source PDF.
export interface LegacyPathwayFigure {
  num: number; // 1-16, matches the canonical pathway order used elsewhere in the app
  name: string; // e.g. "Believing God's Story"
  goal: string; // e.g. "Trusting Jesus"
  pct: number | null; // % "Always/Mostly True", church-wide, as printed. Null if not available.
}

// One entry per of the 4 goals; `pct` null = not available/corrupted in source PDF.
export interface LegacyGoalFigure {
  goal: string; // e.g. "Trusting Jesus"
  pct: number | null;
}

export interface LegacyMaturityFigure {
  label: string; // e.g. "Jesus Centered" — as printed, may not exactly match current MATURITY_LABELS wording
  pct: number;
}

export interface LegacySpiritualChangeFigure {
  label: string; // e.g. "Growing significantly"
  pct: number;
}

// Freeform printed demographic breakdowns, kept as printed (label -> pct),
// grouped by the category heading used in the source report.
export type LegacyDemographics = Record<string, Record<string, number>>;

export interface LegacySnapshotSummary {
  sourceLabel: string; // e.g. "SJI 2017 Jesus Journey Report"
  reportDate: string | null; // YYYY-MM-DD as printed on the report footer, if shown
  surveyWindow: string | null; // free text as printed, e.g. "2017-09-29 to 2017-10-15"
  maturityDistribution: LegacyMaturityFigure[];
  spiritualChangeDistribution: LegacySpiritualChangeFigure[];
  goalAverages: LegacyGoalFigure[]; // length 4, in Goal 1-4 order
  pathwayAverages: LegacyPathwayFigure[]; // length 16, in Pathway 1-16 order
  demographics: LegacyDemographics;
  notes: string | null; // free text flag for anything an admin should know, e.g. corruption/date caveats
}

export const legacySnapshots = pgTable("legacy_snapshots", {
  id: text("id").primaryKey(), // uuid
  churchId: text("church_id").notNull().references(() => churches.id),
  respondentCount: integer("respondent_count").notNull(), // printed n
  summaryJson: text("summary_json").notNull(), // LegacySnapshotSummary, JSON-encoded
  sourceFileNote: text("source_file_note"), // which uploaded PDF(s) this was transcribed from, for audit trail
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("legacy_snapshots_church_id_idx").on(t.churchId)]);

export type LegacySnapshotRow = typeof legacySnapshots.$inferSelect;
export type InsertLegacySnapshotRow = typeof legacySnapshots.$inferInsert;

// ---------------------------------------------------------------------------
// Client-journey email audit log. One row per (message, recipient) attempt.
// The unique idempotency key prevents duplicate sends across retries,
// restarts, and overlapping cron runs; admin resends use a fresh key.
// ---------------------------------------------------------------------------
export const EMAIL_EVENT_STATUSES = ["sending", "sent", "failed", "skipped"] as const;
export const churchEmailEvents = pgTable("church_email_events", {
  id: text("id").primaryKey(),
  churchId: text("church_id").notNull().references(() => churches.id),
  waveId: text("wave_id").references(() => surveyWaves.id),
  eventType: text("event_type").notNull(),
  recipientEmail: text("recipient_email").notNull(),
  recipientRole: text("recipient_role").notNull(), // primary | coordinator | pastor | inquirer | internal
  status: text("status", { enum: EMAIL_EVENT_STATUSES }).notNull(),
  providerMessageId: text("provider_message_id"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  errorMessage: text("error_message"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  triggeredBy: text("triggered_by").notNull().default("system"), // system | admin
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
}, (t) => [index("church_email_events_church_id_idx").on(t.churchId)]);
export type ChurchEmailEvent = typeof churchEmailEvents.$inferSelect;
