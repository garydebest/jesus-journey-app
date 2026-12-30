import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { JJLogo } from "@/lib/logo";
import { churchApiRequest } from "@/lib/churchAuth";
import { friendlyError } from "@/lib/friendlyError";
import { money } from "@/lib/movementText";
import { longDate } from "@shared/movements";
import { gstOn, monthName, normalizeGst, type InvoiceView } from "@shared/payouts";

/** Opened from a payee's email. Opening it changes nothing; the button confirms. */
export function PayoutInvoice({ token }: { token: string }) {
  const [inv, setInv] = useState<InvoiceView | null>(null), [gst, setGst] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const post = (path: string, body: object) => churchApiRequest(null, "POST", path, { token, ...body }).then((r) => r.json());
  useEffect(() => { post("/api/payout-invoice", {}).then((v: InvoiceView) => { setInv(v); setGst(v.gstNumber ?? ""); }).catch((e) => setError(friendlyError(e))); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps
  async function confirm() {
    setBusy(true); setError(null);
    try { setInv(await post("/api/payout-invoice/confirm", { gstNumber: gst, subtotalCents: inv!.subtotalCents })); } catch (e) { setError(friendlyError(e)); } finally { setBusy(false); }
  }
  const draft = inv?.status === "draft", tax = inv ? (draft ? (normalizeGst(gst) ? gstOn(inv.subtotalCents) : 0) : inv.gstCents) : 0;
  return (
    <main className="min-h-screen bg-background px-4 py-12">
      <div className="w-full max-w-lg mx-auto">
        <JJLogo className="h-10 w-16 mx-auto mb-8" />
        {!inv && !error && <p className="text-center text-sm text-muted-foreground">Loading your invoice...</p>}
        {!inv && error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {inv && <Card>
          <CardHeader><CardTitle className="text-lg" role="heading" aria-level={1} data-testid="text-invoice-title">{draft ? "Check and confirm your invoice" : inv.status === "paid" ? "Invoice paid" : "Invoice confirmed"}</CardTitle>
            <CardDescription>Invoice {inv.number}, {monthName(inv.month)}</CardDescription></CardHeader>
          <CardContent className="space-y-5 text-sm leading-relaxed">
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1"><dt className="text-muted-foreground">From</dt><dd className="break-words">{inv.payee}{!draft && inv.gstNumber && `, GST/HST ${inv.gstNumber}`}</dd><dt className="text-muted-foreground">To</dt><dd>Gary Best Consulting (Jesus Journey)</dd></dl>
            <table className="w-full"><caption className="sr-only">Items on this invoice</caption><tbody>
              {inv.items.map((i, n) => <tr key={n} className="border-t"><th scope="row" className="py-2 pr-3 text-left font-normal break-words">{i.church}<span className="block text-muted-foreground">{i.referral ? "Church paid" : "Debrief completed"} {longDate(i.date)}</span></th><td className="py-2 text-right align-top whitespace-nowrap">{money(i.cents, inv.currency)}</td></tr>)}
              {tax > 0 && <tr className="border-t"><th scope="row" className="py-2 text-left font-normal">GST (5%)</th><td className="py-2 text-right">{money(tax, inv.currency)}</td></tr>}
              <tr className="border-t font-semibold"><th scope="row" className="py-2 text-left">Total</th><td className="py-2 text-right" data-testid="text-invoice-total">{money(inv.subtotalCents + tax, inv.currency)}</td></tr>
            </tbody></table>
            {draft && <>
              <div className="space-y-1.5"><Label htmlFor="gst">GST/HST number (optional)</Label><Input id="gst" value={gst} onChange={(e) => setGst(e.target.value)} placeholder="123456789 RT0001" autoComplete="off" data-testid="input-gst" />
                <p className="text-muted-foreground">Leave this empty if you are not registered for GST/HST.</p></div>
              <Button className="w-full" onClick={confirm} disabled={busy} data-testid="button-confirm-invoice">{busy ? "Please wait..." : "Confirm invoice"}</Button>
              <p className="text-muted-foreground">If something is wrong, don't confirm it. Write to <a className="underline" href="mailto:admin@jesusjourney.life">admin@jesusjourney.life</a>.</p></>}
            {(inv.status === "confirmed" || inv.status === "batched") && <p>Thank you. We will email you when your payment is sent.</p>}
            {inv.status === "paid" && inv.paidAt && <p>Payment was sent on {longDate(inv.paidAt.slice(0, 10))}. It may take a few days to reach your account.</p>}
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          </CardContent>
        </Card>}
      </div>
    </main>
  );
}
