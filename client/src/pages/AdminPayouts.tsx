import { useCallback, useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { adminApiRequest, useAdminAuth } from "@/lib/adminAuth";
import { friendlyError } from "@/lib/friendlyError";
import { INVOICE_STATUS, money } from "@/lib/movementText";
import { longDate } from "@shared/movements";
import { monthName, type InvoiceView } from "@shared/payouts";

interface Item { id: string; church: string; payee: string; cents: number; currency: string; date: string; held: string | null }
interface Payee { id: string; name: string; kind: string; gstNumber: string | null; wiseRecipientId: string | null; wiseRecipient: string | null }
interface Total { month: string; payee: string; currency: string; feeCents: number; gstCents: number; cadCents: number }
interface Owed { month: string; payee: string; currency: string; debriefCents: number; referralCents: number; cents: number }
interface Data { owed: Owed[];  wiseConnected: boolean; items: Item[]; payees: Payee[]; invoices: InvoiceView[]; totals: Total[] }
const selectClass = "h-9 w-full sm:w-80 max-w-full rounded-md border border-input bg-background px-2 text-base md:text-sm";

/** Owner only. The server refuses everyone else. */
export function AdminPayouts() {
  const { token } = useAdminAuth(), [, setLocation] = useLocation();
  const [data, setData] = useState<Data | null>(null), [recipients, setRecipients] = useState<{ id: string; label: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null), [busy, setBusy] = useState(false), [year, setYear] = useState("");
  const get = useCallback((url: string) => adminApiRequest(token, "GET", url).then((r) => r.json()), [token]);
  const load = useCallback(async () => {
    const d: Data = await get("/api/admin/payouts"); setData(d);
    if (d.wiseConnected && d.payees.length) get("/api/admin/payouts/wise-recipients").then((r) => setRecipients(r.recipients)).catch((e) => setError(friendlyError(e)));
  }, [get]);
  useEffect(() => { if (!token) setLocation("/admin/login"); else load().catch((e) => setError(friendlyError(e))); }, [token, load, setLocation]);
  const run = async (method: string, url: string, body?: unknown, ask?: string) => {
    if (ask && !window.confirm(ask)) return;
    setBusy(true); setError(null); setNotice(null);
    try { const r = await (await adminApiRequest(token, method, `/api/admin/payouts${url}`, body)).json(); await load(); setNotice(r.detail ?? "Saved."); } catch (e) { setError(friendlyError(e)); } finally { setBusy(false); }
  };
  const recordPaid = (i: InvoiceView) => {
    if (i.currency === "cad") return run("POST", `/invoices/${i.id}/paid`, {}, `Record ${money(i.totalCents, i.currency)} to ${i.payee} as already paid? They will be told by email.`);
    const cost = window.prompt(`What did this ${money(i.totalCents, i.currency)} payment cost in Canadian dollars?`);
    if (cost) return run("POST", `/invoices/${i.id}/paid`, { cadAmount: cost.replace(/[$,\s]/g, "") });
  };
  const years = Array.from(new Set(data?.totals.map((t) => t.month.slice(0, 4)) ?? [])), shownYear = year || years[0] || "";
  const yearRows = data?.totals.filter((t) => t.month.startsWith(shownYear)) ?? [];
  const byPayee = Array.from(yearRows.reduce((m, t) => { const x = m.get(t.payee) ?? { cad: 0, gst: 0 }; x.cad += t.cadCents; if (t.currency === "cad") x.gst += t.gstCents; return m.set(t.payee, x); }, new Map<string, { cad: number; gst: number }>()));
  const held = data?.items.filter((i) => i.held) ?? [], coming = data?.items.filter((i) => !i.held) ?? [], open = data?.invoices.filter((i) => i.status !== "paid") ?? [];
  return <div className="min-h-screen bg-background">
    <header className="border-b"><div className="max-w-5xl mx-auto px-4 py-4 flex items-center justify-between gap-3"><h1 className="text-lg font-semibold">Payouts</h1><Button variant="outline" size="sm" onClick={() => setLocation("/admin")}>Back to churches</Button></div></header>
    <main className="max-w-5xl mx-auto px-4 py-8 space-y-6 text-sm">
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && <Alert><AlertDescription role="status">{notice}</AlertDescription></Alert>}
      {!data && !error && <p className="text-muted-foreground">Loading payouts...</p>}
      {data && <>
        <Card data-testid="card-owed"><CardHeader><CardTitle className="text-lg">Owed to each facilitator</CardTitle><CardDescription>Earned and not yet paid, by the month it was earned, before GST. Items that need your decision are not included.</CardDescription></CardHeader>
          <CardContent className="overflow-x-auto">{data.owed.length ? <table className="w-full min-w-[30rem]"><thead><tr className="text-left text-muted-foreground"><th className="py-1 font-normal">Month</th><th className="font-normal">Facilitator or movement</th><th className="text-right font-normal">Debriefs</th><th className="text-right font-normal">Referrals</th><th className="text-right font-normal">Owed</th></tr></thead><tbody>{data.owed.map((o) => <tr key={o.month + o.payee + o.currency} className="border-t"><td className="py-2 pr-2">{monthName(o.month)}</td><td className="pr-2">{o.payee}</td><td className="text-right">{money(o.debriefCents, o.currency)}</td><td className="text-right">{money(o.referralCents, o.currency)}</td><td className="text-right font-medium">{money(o.cents, o.currency)}</td></tr>)}</tbody></table> : <p className="text-muted-foreground">Nothing is owed.</p>}</CardContent></Card>
        <Card><CardHeader><CardTitle className="text-lg">This month</CardTitle><CardDescription>Invoices go out on the 1st for debriefs completed and referral fees earned the month before. {data.wiseConnected ? "Once they are confirmed, the payments are prepared in Wise for you to approve. Nothing is sent until you approve it there." : "Wise is not connected, so pay each confirmed invoice yourself and record it here."}</CardDescription></CardHeader>
          <CardContent className="space-y-4">
            {open.length ? <ul className="divide-y">{open.map((i) => <li key={i.id} className="py-3 flex flex-wrap items-center justify-between gap-3" data-testid={`payout-invoice-${i.id}`}>
              <div className="min-w-0"><p className="font-medium break-words">{i.payee}: {money(i.totalCents, i.currency)}</p><p className="text-muted-foreground break-words">{monthName(i.month)}, {i.number}: {i.items.map((x) => x.church).join(", ")}</p></div>
              <div className="flex flex-wrap items-center gap-2"><Badge variant="secondary">{INVOICE_STATUS[i.status]}</Badge>{i.status === "confirmed" && <Button variant="outline" size="sm" disabled={busy} onClick={() => recordPaid(i)}>Record as paid</Button>}</div></li>)}</ul> : <p className="text-muted-foreground">No invoices are waiting.</p>}
            <Button variant="outline" size="sm" disabled={busy} onClick={() => run("POST", "/run")} data-testid="button-run-payouts">{busy ? "Please wait..." : data.wiseConnected ? "Prepare confirmed payments now" : "Update now"}</Button>
          </CardContent></Card>
        {held.length > 0 && <Card><CardHeader><CardTitle className="text-lg">Needs your decision</CardTitle><CardDescription>These are not paid until you approve them.</CardDescription></CardHeader><CardContent><ul className="divide-y">{held.map((i) => <li key={i.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 max-w-xl"><p className="font-medium break-words">{i.church}: {money(i.cents, i.currency)} to {i.payee}</p><p className="text-muted-foreground">{i.held}</p></div>
          <div className="flex gap-2"><Button size="sm" disabled={busy} onClick={() => run("POST", `/items/${i.id}/approve`)}>Approve</Button><Button variant="outline" size="sm" disabled={busy} onClick={() => run("POST", `/items/${i.id}/remove`, {}, `Remove this payout for ${i.church}? Nobody will be paid for it.`)}>Remove</Button></div></li>)}</ul></CardContent></Card>}
        <Card><CardHeader><CardTitle className="text-lg">Not yet invoiced</CardTitle></CardHeader><CardContent>{coming.length ? <ul className="divide-y">{coming.map((i) => <li key={i.id} className="py-2 flex justify-between gap-3"><span className="min-w-0 break-words">{i.church}, {longDate(i.date)}<span className="block text-muted-foreground">{i.payee}</span></span><span>{money(i.cents, i.currency)}</span></li>)}</ul> : <p className="text-muted-foreground">No debriefs or referral fees are waiting for an invoice.</p>}</CardContent></Card>
        {data.payees.length > 0 && <Card><CardHeader><CardTitle className="text-lg">Payees</CardTitle><CardDescription>{data.wiseConnected ? "Add each payee as a recipient in Wise, then choose them here once." : "You can choose Wise accounts here once Wise is connected."}</CardDescription></CardHeader><CardContent><ul className="divide-y">{data.payees.map((p) => <li key={p.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0"><p className="font-medium break-words">{p.name}</p><p className="text-muted-foreground">{p.kind === "movement" ? "Movement" : "Facilitator"}{p.gstNumber && `, GST/HST ${p.gstNumber}`}</p></div>
          {data.wiseConnected && <select aria-label={`Wise account for ${p.name}`} className={selectClass} disabled={busy || !recipients} value={p.wiseRecipientId ?? ""} onChange={(e) => { const label = e.target.selectedOptions[0].text; void run("PATCH", `/payees/${p.id}`, { recipientId: e.target.value || null }, `Set the Wise account for ${p.name} to: ${label}?`); }}>
            <option value="">Not chosen</option>{p.wiseRecipientId && !recipients?.some((r) => r.id === p.wiseRecipientId) && <option value={p.wiseRecipientId}>{p.wiseRecipient}</option>}{recipients?.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select>}</li>)}</ul></CardContent></Card>}
        {years.length > 0 && <Card><CardHeader><div className="flex flex-wrap items-center justify-between gap-3"><CardTitle className="text-lg">Paid in {shownYear}</CardTitle>{years.length > 1 && <select aria-label="Year" className="h-9 rounded-md border border-input bg-background px-2 text-base md:text-sm" value={shownYear} onChange={(e) => setYear(e.target.value)}>{years.map((y) => <option key={y}>{y}</option>)}</select>}</div><CardDescription>For your bookkeeping. Wise fees are not included.</CardDescription></CardHeader>
          <CardContent className="space-y-6 overflow-x-auto">
            <table className="w-full min-w-[30rem]"><caption className="text-left font-medium pb-2">By month</caption><thead><tr className="text-left text-muted-foreground"><th className="py-1 font-normal">Month</th><th className="font-normal">Payee</th><th className="text-right font-normal">Fees</th><th className="text-right font-normal">GST</th><th className="text-right font-normal">Total in CAD</th></tr></thead><tbody>{yearRows.map((t) => <tr key={t.month + t.payee + t.currency} className="border-t"><td className="py-2 pr-2">{monthName(t.month)}</td><td className="pr-2">{t.payee}</td><td className="text-right">{money(t.feeCents, t.currency)}</td><td className="text-right">{money(t.gstCents, t.currency)}</td><td className="text-right">{money(t.cadCents, "cad")}</td></tr>)}</tbody></table>
            <table className="w-full"><caption className="text-left font-medium pb-2">Year total by payee</caption><tbody>{byPayee.map(([name, x]) => <tr key={name} className="border-t"><th scope="row" className="py-2 text-left font-normal">{name}</th><td className="text-right">{money(x.cad, "cad")}{x.gst > 0 && `, including ${money(x.gst, "cad")} GST`}</td></tr>)}</tbody></table>
          </CardContent></Card>}
      </>}
    </main></div>;
}
