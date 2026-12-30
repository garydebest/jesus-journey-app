import { longDate, type CycleView, type MovementChurchView, type MovementFees } from "@shared/movements";
import { BALANCE_LABELS } from "@shared/movements";
import type { InvoiceStatus } from "@shared/payouts";

const SYMBOLS: Record<string, string> = { cad: "CA$", usd: "US$", gbp: "£", eur: "€" };
export const money = (cents: number, currency: string) => `${SYMBOLS[currency] ?? ""}${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
export const balanceRows = (fees: MovementFees, currency: string) => [["Up to 9 churches", "No balance"], ...BALANCE_LABELS.map((label, i) => [label, money(fees.balances[i] * 100, currency)])];
export const CHURCH_STATUS: Record<MovementChurchView["status"], string> = { awaiting_confirmation: "Waiting for the church to confirm", joined: "Joined", paid: "Survey purchased", collecting: "Survey open", finished: "Finished" };
export const CYCLE_STATUS: Record<CycleView["status"], string> = { pending_payment: "Waiting for setup payment", pilot: "Pilot", open: "Open", short: "Ended with fewer than three churches", refund_requested: "Refund in progress", refunded: "Refunded", ended: "Ended", released: "Report ready" };
export const cycleDates = (c: CycleView) => `${longDate(c.startsOn)} to ${longDate(c.endsOn)}`;
/** Opens the tab before asking for the link, or Safari blocks it. */
export async function openInTab(getUrl: () => Promise<string>) {
  const tab = window.open("", "_blank");
  try {
    const full = new URL(await getUrl(), window.location.href).toString();
    if (tab && !tab.closed) tab.location.href = full; else window.location.href = full;
  } catch (err) { tab?.close(); throw err; }
}
export const INVOICE_STATUS: Record<InvoiceStatus, string> = { draft: "Waiting for the payee", confirmed: "Ready to pay", batched: "Prepared in Wise", paid: "Paid" };
