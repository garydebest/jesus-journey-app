// ---------------------------------------------------------------------------
// Movements and networks: rules shared by the server and the browser.
// ---------------------------------------------------------------------------
import { z } from "zod";
import type { TrainingView } from "./payouts";

export const MOVEMENT_MIN_CHURCHES = 3;
export const FIRST_CYCLE_MONTHS = 12;
export const LATER_CYCLE_MONTHS = 24;
export const EXTENSION_MONTHS = 6;

export const MOVEMENT_CODE_MESSAGE = "This is a movement code for church sign-up. Please ask your church for its survey code.";
export const isMovementCode = (code: string) => /^\s*MOVE-/i.test(code);
export const normalizeMovementCode = (code: string) => code.trim().toUpperCase().replace(/\s+/g, "");

/** Whole currency units. `balances` are in the order of BALANCE_FROM. */
export interface MovementFees { setup: number; balances: number[] }
export const BALANCE_FROM = [10, 25, 50, 100];
export const BALANCE_LABELS = ["10–24 churches", "25–49 churches", "50–99 churches", "100 or more churches"];
export function movementBalance(fees: MovementFees, churches: number): number {
  let due = 0;
  BALANCE_FROM.forEach((from, i) => { if (churches >= from) due = fees.balances[i]; });
  return due;
}

/** YYYY-MM-DD plus whole months; the 31st becomes the last day of a shorter month. */
export function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}
export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);
}
/** The last day of a cycle: a 12-month cycle from January 15 ends on January 14. */
export const cycleEnd = (startsOn: string, months: number) => addDays(addMonths(startsOn, months), -1);

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date.").refine((s) => {
  const t = Date.parse(s + "T00:00:00Z"); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}, "Choose a valid date.");
export const movementSignupSchema = z.object({
  name: z.string().trim().min(2, "Enter your movement's name.").max(120),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Choose your head office country."),
  leaderName: z.string().trim().min(2, "Enter the movement leader's name.").max(120),
  leaderEmail: z.string().trim().toLowerCase().email("Enter a valid email address.").max(200),
  password: z.string().min(8, "Password must be at least 8 characters.").max(200),
  expectedChurches: z.coerce.number().int().min(MOVEMENT_MIN_CHURCHES, "A movement needs at least three churches.").max(5000),
  startsOn: isoDate,
  /** From an earlier pilot. Joins that movement's record instead of making a second one. */
  pilotCode: z.string().trim().max(40).optional(),
});

/** Gary creates a pilot movement in Admin. The leader chooses a password from the welcome email. */
export const pilotMovementSchema = movementSignupSchema.omit({ password: true, startsOn: true, pilotCode: true });
export const movementLeaderSchema = movementSignupSchema.pick({ leaderName: true, leaderEmail: true });

/** "pilot": churches may join and be counted before the setup fee is paid. */
export type CycleStatus = "pending_payment" | "pilot" | "open" | "short" | "refund_requested" | "refunded" | "ended" | "released";
export interface MovementChurchView { churchId: string; name: string; status: "awaiting_confirmation" | "joined" | "paid" | "collecting" | "finished"; responses: number | null; removable: boolean }
export type MovementPdfKind = "report" | "review" | "themes" | "facilitator";
export interface CycleView {
  canExtend: boolean; churchCount: number | null; refundedCents: number | null;
  id: string; number: number; status: CycleStatus; startsOn: string; endsOn: string; extended: boolean; setupCents: number; currency: string;
  finished: number; responses: number; signedUp: number; balanceCents: number | null; balancePaid: boolean; invoiceUrl: string | null;
  reportReady: boolean; debriefBookedAt: string | null; debriefCompletedAt: string | null; debriefUrl: string | null;
}
export interface MovementView {
  id: string; name: string; leaderName: string; leaderEmail: string; country: string; expectedChurches: number; code: string | null; invitationUrl: string | null;
  invitation: { subject: string; body: string } | null; fees: MovementFees; currency: string; cycles: CycleView[]; churches: MovementChurchView[]; canStartNextCycle: boolean; training?: TrainingView;
}

export const longDate = (iso: string) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });

/** The invitation a movement leader copies and sends to a church. */
export function invitationEmail(m: { name: string; leaderName: string; code: string; invitationUrl: string; endsOn: string }): { subject: string; body: string } {
  return { subject: "An invitation to take part in Jesus Journey together", body: `Hello [Church leader],

${m.name} is inviting its churches to take part in Jesus Journey, a survey that helps people and churches see where they are on their journey with Jesus.

Your church will choose its own dates, pay the standard price and receive its own reports and debrief. Your combined totals will also be added to one overall movement report. We will see that your church has taken part and how many people responded. We will not see your church's results. If we provide your facilitator, that person will keep your results confidential, and you may ask for someone from outside our movement.

To join:

1. Go to ${m.invitationUrl}
2. Create your church account. Check that our movement code, ${m.code}, is filled in.
3. Choose your survey size and pay. For the size, use your average attendance aged 16 and older, plus 50%. For example, 100 becomes 150.
4. Close your survey by ${longDate(m.endsOn)}.

If your church already has a Jesus Journey account, please reply to this email instead of signing up again.

${m.leaderName}` };
}

const COUNTRY_CODES = "AD AE AF AG AI AL AM AO AR AS AT AU AW AZ BA BB BD BE BF BG BH BI BJ BM BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CK CL CM CN CO CR CU CV CW CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FO FR GA GB GD GE GG GH GI GL GM GN GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MO MR MS MT MU MV MW MX MY MZ NA NC NE NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PR PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WS XK YE ZA ZM ZW".split(" ");
export function countryOptions(): { code: string; name: string }[] {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const all = COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name));
  const first = ["CA", "US", "GB"];
  return [...first.map((c) => all.find((x) => x.code === c)!), ...all.filter((x) => !first.includes(x.code))];
}

/** Churches an owner can add to a movement, by name, from the grouped list at GET /api/admin/churches. */
export const churchOptions = (groups: { church: { id: string; name: string; primaryContactEmail: string; isDemo?: boolean | null } }[]) => groups.map((g) => g.church)
  .filter((c) => !c.isDemo && !c.primaryContactEmail.startsWith("legacy+")).map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
