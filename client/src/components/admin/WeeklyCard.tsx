import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { adminApiRequest } from "@/lib/adminAuth";
import { friendlyError } from "@/lib/friendlyError";
import { longDate } from "@shared/movements";
import { WEEKLY_SECTIONS, inProgress, type WeeklyItem, type WeeklyReport } from "@shared/weekly";

/** This week's list, current every time Admin opens. Printing Admin prints only this card. */
export function WeeklyCard({ token, onOpenChurch }: { token: string; onOpenChurch: (churchId: string) => void }) {
  const [report, setReport] = useState<WeeklyReport | null>(null), [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false), [last, setLast] = useState<WeeklyItem | null>(null), [busy, setBusy] = useState(false);
  const load = useCallback(() => adminApiRequest(token, "GET", "/api/admin/weekly").then((r) => r.json()).then(setReport), [token]);
  useEffect(() => { load().catch((e) => setError(friendlyError(e))); }, [load]);
  const mark = async (item: WeeklyItem, done: boolean) => {
    setBusy(true); setError(null);
    try { await adminApiRequest(token, "POST", "/api/admin/weekly/done", { key: item.key, done }); setLast(done ? item : null); await load(); } catch (e) { setError(friendlyError(e)); } finally { setBusy(false); }
  };
  if (!report) return error ? <p role="alert" className="text-sm text-destructive print:hidden">This week's list could not be loaded. {error}</p> : <p className="text-sm text-muted-foreground print:hidden">Loading this week's list...</p>;
  const counts = [[report.now.length, "to do now"], [report.calls.length, report.calls.length === 1 ? "call this week" : "calls this week"], [report.waiting.length, "waiting on a church"], [inProgress(report), "surveys in progress"]] as const;
  const stages = report.stages.filter((s) => s.churches.length), more = open ? "" : "hidden print:block";
  return <Card data-testid="card-weekly" className="print:border-0 print:shadow-none"><CardContent className="pt-6 space-y-5 text-sm print:p-0">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-lg font-semibold">This week</h2><p className="text-muted-foreground">{longDate(report.today)}</p></div>
      <div className="flex flex-wrap gap-2 print:hidden"><Button variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="button-weekly-more">{open ? "Show less" : "Show everything"}</Button><Button variant="outline" size="sm" onClick={() => window.print()} data-testid="button-weekly-print">Print</Button></div>
    </div>
    <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 print:grid-cols-4">{counts.map(([n, label], i) => <div key={label} className="flex flex-col-reverse"><dt className="text-muted-foreground">{label}</dt><dd className={`text-2xl font-semibold tabular-nums ${i === 0 && n ? "text-destructive" : ""}`}>{n}</dd></div>)}</dl>
    {error && <p role="alert" className="text-destructive print:hidden">{error}</p>}
    {last && <p role="status" className="print:hidden">{last.church}: marked done. <button type="button" className="underline font-medium" disabled={busy} onClick={() => mark(last, false)}>Undo</button></p>}
    {WEEKLY_SECTIONS.map((s, i) => <section key={s.key} className={i < 2 ? "" : more} aria-labelledby={`weekly-${s.key}`}>
      <h3 id={`weekly-${s.key}`} className="font-semibold">{s.title}</h3>
      {report[s.key].length ? <ul className="mt-1 divide-y">{report[s.key].map((item) => <li key={item.key} className="py-2.5 flex items-start gap-3 break-inside-avoid" data-testid={`weekly-${item.key}`}>
        <span aria-hidden="true" className="hidden print:inline text-lg leading-5">☐</span>
        <div className="min-w-0 flex-1">
          {item.churchId ? <button type="button" className="text-left font-medium underline-offset-4 hover:underline break-words" onClick={() => onOpenChurch(item.churchId!)}>{item.church}</button> : <span className="font-medium break-words">{item.church}</span>}
          <p className="break-words">{item.task}</p><p className="text-muted-foreground break-words">{item.why}{report.owner && ` · ${item.who}`}</p>
        </div>
        {item.canDone && <Button variant="outline" size="sm" className="print:hidden" disabled={busy} aria-label={`Done: ${item.church}, ${item.task}`} onClick={() => mark(item, true)}>Done</Button>}
      </li>)}</ul> : <p className="mt-1 text-muted-foreground">{s.empty}</p>}
    </section>)}
    <section className={more}><h3 className="font-semibold">Where every survey stands</h3>{stages.length ? <dl className="mt-1 divide-y">{stages.map((s) => <div key={s.stage} className="py-2 sm:flex gap-4"><dt className="sm:w-64 shrink-0">{s.stage} ({s.churches.length})</dt><dd className="text-muted-foreground break-words">{s.churches.join(", ")}</dd></div>)}</dl> : <p className="mt-1 text-muted-foreground">No surveys are in progress.</p>}</section>
    <section className={more}><h3 className="font-semibold">{report.owner ? "Money and administration" : "Your invoice"}</h3>{report.money.length ? <dl className="mt-1 divide-y">{report.money.map((m) => <div key={m.item + m.detail} className="py-2 sm:flex gap-4"><dt className="sm:w-64 shrink-0">{m.item}</dt><dd className="text-muted-foreground break-words">{m.detail}</dd></div>)}</dl> : <p className="mt-1 text-muted-foreground">{report.owner ? "Nothing is owed or waiting." : "No invoice is waiting."}</p>}</section>
    <p className={`text-muted-foreground ${more}`}>Items leave this list when the work is recorded. Choose Done only for a call or note the app cannot see.</p>
  </CardContent></Card>;
}
