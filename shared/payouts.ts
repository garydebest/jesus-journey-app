// Movement-provided facilitators and monthly payouts: rules shared by the server and the browser.

/** Whole currency units. `base` covers up to two people in one session. `credit` is paid to the movement per church served. */
export interface TrainingFees { base: number; extra: number; credit: number }
export const TRAINING_BASE_PEOPLE = 2;
export const TRAINING_MAX_PEOPLE = 12;
export const trainingPrice = (fees: TrainingFees, people: number) => fees.base + Math.max(0, people - TRAINING_BASE_PEOPLE) * fees.extra;

/** What Gary pays a facilitator of his own for one church, in Canadian dollars. */
export const FACILITATOR_FEE_CENTS = 30000;
/** What Gary pays for leading one paid campus debrief (December 29, 2026). */
export const CAMPUS_DEBRIEF_FEE_CENTS = 20000;

/** Paid once, on a church's first survey, to the facilitator who introduced it (Canadian dollars, by adults 16+). */
export const REFERRAL_FEES: { max: number | null; cents: number }[] = [
  { max: 200, cents: 5000 }, { max: 400, cents: 10000 }, { max: 700, cents: 20000 },
  { max: 1200, cents: 30000 }, { max: 1500, cents: 40000 }, { max: null, cents: 50000 },
];
export const referralFee = (adults: number) => REFERRAL_FEES.find((f) => f.max === null || adults <= f.max)!.cents;
/** The church must buy within this many days of the referral being recorded. */
export const REFERRAL_DAYS = 90;
export type ReferralState = "waiting" | "late" | "no_fee" | "held" | "owed" | "invoiced" | "paid" | "removed";
export interface ReferralView { churchId: string; adminId: string; name: string; recordedOn: string; buyBy: string; paidOn: string | null; cents: number | null; state: ReferralState }

/** Gary's business address is in British Columbia, so a registered supplier charges 5% GST. */
export const GST_RATE = 0.05;
export const gstOn = (cents: number) => Math.round(cents * GST_RATE);
/** A Canadian GST/HST account: nine digits, RT, four digits. Returns null if it does not look like one. */
export function normalizeGst(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^\d{9}RT\d{4}$/.test(s) ? s : null;
}

/** "2027-01" becomes the month before it. */
export function previousMonth(isoDay: string): string {
  const [y, m] = isoDay.split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}
export const monthName = (month: string) => new Date(month + "-01T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });

export type InvoiceStatus = "draft" | "confirmed" | "batched" | "paid";
export interface InvoiceView {
  id: string; number: string; month: string; status: InvoiceStatus; payee: string; currency: string;
  items: { church: string; date: string; cents: number; referral: boolean }[];
  subtotalCents: number; gstCents: number; totalCents: number; gstNumber: string | null; confirmedAt: string | null; paidAt: string | null;
}
export interface TrainingView {
  fees: TrainingFees; sessions: { id: string; people: number; paidAt: string; heldOn: string | null }[];
  facilitators: { id: string; name: string }[]; credits: { month: string; totalCents: number; currency: string; status: InvoiceStatus }[];
}
