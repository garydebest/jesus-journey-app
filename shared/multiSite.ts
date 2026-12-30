// ---------------------------------------------------------------------------
// Multi-site churches (December 2026). One survey for the whole church, with a
// separate participant code for every campus. All campuses open and close
// together; answers are recorded with their campus and purged at close.
// ---------------------------------------------------------------------------
import { z } from "zod";

/** Fewest responses for a campus to receive its own report. */
export const CAMPUS_MIN_RESPONSES = 30;
/** Fewest people that may be left when campus results are subtracted from the overall report. */
export const CAMPUS_REMAINDER_MIN = 10;
export const MIN_CAMPUSES = 2;
export const MAX_CAMPUSES = 40;
export const MAX_LEADERS_PER_CAMPUS = 2;

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((v) => v || undefined);
const optionalEmail = z.string().trim().max(200).optional().transform((v) => v?.toLowerCase() || undefined)
  .refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Enter a valid campus leader email.");

export const campusInputSchema = z.object({
  name: z.string().trim().min(1, "Enter a name for every campus.").max(80),
  adults: z.number({ error: "Enter the number of adults for every campus." }).int().min(1, "Enter the number of adults for every campus.").max(1000000),
  leaderName: optionalText(200),
  leaderEmail: optionalEmail,
  debrief: z.boolean().default(false),
});
export type CampusInput = z.infer<typeof campusInputSchema>;

export const campusListSchema = z.array(campusInputSchema)
  .min(MIN_CAMPUSES, "Add at least two campuses.")
  .max(MAX_CAMPUSES, `Add up to ${MAX_CAMPUSES} campuses. Please contact us if you have more.`)
  .refine((list) => new Set(list.map((c) => c.name.toLowerCase())).size === list.length, "Give each campus a different name.");

export const campusEditSchema = campusInputSchema.omit({ debrief: true }).partial();

export type CampusReportStatus = "reported" | "below_minimum" | "withheld";

/**
 * Which campuses receive their own report.
 *
 * Everyone's answers are in the overall report, so anyone holding it together
 * with the campus reports could subtract them. The campuses without a report
 * must therefore never be a single campus or a very small group: when they
 * would be, the smallest reported campus is withheld too.
 */
export function chooseReportedCampuses(counts: { id: string; count: number }[]): Map<string, CampusReportStatus> {
  const status = new Map<string, CampusReportStatus>(
    counts.map((c) => [c.id, c.count >= CAMPUS_MIN_RESPONSES ? "reported" : "below_minimum"]),
  );
  for (;;) {
    const hidden = counts.filter((c) => status.get(c.id) !== "reported" && c.count > 0);
    const people = hidden.reduce((n, c) => n + c.count, 0);
    if (hidden.length === 0 || (hidden.length >= 2 && people >= CAMPUS_REMAINDER_MIN)) return status;
    const smallest = counts.filter((c) => status.get(c.id) === "reported").sort((a, b) => a.count - b.count)[0];
    if (!smallest) return status;
    status.set(smallest.id, "withheld");
  }
}

const SINGLE_FIELDS = ["gender", "ageGroup", "relationshipStatus", "attendanceFrequency", "tenure", "smallGroupFrequency", "volunteerFrequency"] as const;
const LIST_FIELDS = ["childrenInHousehold", "raceEthnicity"] as const;
type Row = { campusId?: string | null } & Partial<Record<(typeof SINGLE_FIELDS)[number] | (typeof LIST_FIELDS)[number], string | null>>;

function listValues(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [raw]; } catch { return [raw]; }
}

/**
 * Rows for each reported campus, with the 10-person demographic floor extended
 * to subtraction. If a group could be shown at some campuses but the people
 * left over (overall minus those campuses) would number 1 to 9, the group is
 * blanked in the smallest campus report until nobody is exposed.
 */
export function campusReportRows<T extends Row>(rows: T[], reportedIds: string[]): Map<string, T[]> {
  const out = new Map<string, T[]>(reportedIds.map((id) => [id, rows.filter((r) => r.campusId === id)]));
  const blank = new Map<string, Map<string, Set<string>>>(); // campus -> field -> values
  for (const field of [...SINGLE_FIELDS, ...LIST_FIELDS]) {
    const isList = (LIST_FIELDS as readonly string[]).includes(field);
    const values = (r: T) => isList ? listValues(r[field]) : r[field] ? [r[field] as string] : [];
    const total = new Map<string, number>();
    const byCampus = new Map<string, Map<string, number>>();
    for (const r of rows) for (const v of Array.from(new Set(values(r)))) {
      total.set(v, (total.get(v) ?? 0) + 1);
      const c = byCampus.get(v) ?? new Map<string, number>();
      if (r.campusId) c.set(r.campusId, (c.get(r.campusId) ?? 0) + 1);
      byCampus.set(v, c);
    }
    for (const [v, all] of Array.from(total.entries())) {
      const shown = reportedIds.map((id) => ({ id, n: byCampus.get(v)!.get(id) ?? 0 }))
        .filter((c) => c.n >= CAMPUS_REMAINDER_MIN).sort((a, b) => b.n - a.n);
      const left = () => all - shown.reduce((n, c) => n + c.n, 0);
      while (shown.length && left() > 0 && left() < CAMPUS_REMAINDER_MIN) {
        const { id } = shown.pop()!;
        const fields = blank.get(id) ?? new Map<string, Set<string>>();
        fields.set(field, (fields.get(field) ?? new Set<string>()).add(v));
        blank.set(id, fields);
      }
    }
  }
  for (const [id, fields] of Array.from(blank.entries())) {
    out.set(id, out.get(id)!.map((row) => {
      const copy: any = { ...row };
      for (const [field, hidden] of Array.from(fields.entries())) {
        if ((LIST_FIELDS as readonly string[]).includes(field)) {
          const kept = listValues(copy[field]).filter((v) => !hidden.has(v));
          if (kept.length !== listValues(copy[field]).length) copy[field] = kept.length ? JSON.stringify(kept) : null;
        } else if (hidden.has(copy[field])) copy[field] = null;
      }
      return copy as T;
    }));
  }
  return out;
}

/** What the church sees when a campus has no report of its own. */
export const CAMPUS_STATUS_TEXT: Record<Exclude<CampusReportStatus, "reported">, string> = {
  below_minimum: `No separate report: fewer than ${CAMPUS_MIN_RESPONSES} people responded. This campus is included in the overall report, and its campus fees are being refunded.`,
  withheld: "No separate report: it was withheld so that a smaller campus's results cannot be worked out. This campus is included in the overall report, and its campus fees are being refunded.",
};
