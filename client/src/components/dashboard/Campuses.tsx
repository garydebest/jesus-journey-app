// Multi-site churches: campus entry at purchase, campus codes and progress, campus
// reports, and the campus leader's own dashboard.
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { churchApiRequest } from "@/lib/churchAuth";
import { CAMPUS_MIN_RESPONSES, CAMPUS_STATUS_TEXT, MAX_CAMPUSES, MIN_CAMPUSES } from "@shared/multiSite";
import type { WaveWithMeta } from "./PanelYourSurveys";
import { readableError } from "./SurveyPlanner";

export interface CampusMeta {
  id: string; campusId: string; name: string; adults: number; leaderName: string | null; leaderEmail: string | null;
  joinCode: string | null; count: number; debriefPurchased: boolean; debriefBookedAt: string | null; debriefCompletedAt: string | null;
  reportStatus: "reported" | "below_minimum" | "withheld" | null; hasReportPdf: boolean; hasCommentsReportPdf: boolean; refunded: boolean;
}

export interface CampusDraft { name: string; adults: string; leaderName: string; leaderEmail: string; debrief: boolean }
export const newCampus = (): CampusDraft => ({ name: "", adults: "", leaderName: "", leaderEmail: "", debrief: false });
export const campusAdults = (list: CampusDraft[]) => list.reduce((n, c) => n + (Number(c.adults) || 0), 0);

/** Campus rows in the purchase form. */
export function CampusFields({ list, onChange, debriefPrice }: { list: CampusDraft[]; onChange: (list: CampusDraft[]) => void; debriefPrice: string }) {
  const set = (i: number, patch: Partial<CampusDraft>) => onChange(list.map((c, n) => n === i ? { ...c, ...patch } : c));
  return <div className="space-y-3" data-testid="campus-fields">
    {list.map((c, i) => <fieldset key={i} className="rounded-md border p-3 space-y-3">
      <legend className="px-1 text-sm font-medium">Campus {i + 1}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5"><Label htmlFor={`campus-name-${i}`}>Campus name</Label>
          <Input id={`campus-name-${i}`} value={c.name} maxLength={80} required onChange={(e) => set(i, { name: e.target.value })} data-testid={`input-campus-name-${i}`} /></div>
        <div className="space-y-1.5"><Label htmlFor={`campus-adults-${i}`}>Adults (16+)</Label>
          <Input id={`campus-adults-${i}`} type="number" min={1} value={c.adults} required onChange={(e) => set(i, { adults: e.target.value })} data-testid={`input-campus-adults-${i}`} /></div>
        <div className="space-y-1.5"><Label htmlFor={`campus-leader-${i}`}>Campus leader (optional)</Label>
          <Input id={`campus-leader-${i}`} value={c.leaderName} onChange={(e) => set(i, { leaderName: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor={`campus-email-${i}`}>Leader's email (optional)</Label>
          <Input id={`campus-email-${i}`} type="email" value={c.leaderEmail} onChange={(e) => set(i, { leaderEmail: e.target.value })} /></div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" checked={c.debrief} onChange={(e) => set(i, { debrief: e.target.checked })} data-testid={`checkbox-campus-debrief-${i}`} />
          <span>Add a one-hour campus debrief ({debriefPrice})</span></label>
        {list.length > MIN_CAMPUSES && <Button type="button" size="sm" variant="ghost" onClick={() => onChange(list.filter((_, n) => n !== i))}>Remove</Button>}
      </div>
    </fieldset>)}
    {list.length < MAX_CAMPUSES && <Button type="button" variant="outline" size="sm" onClick={() => onChange([...list, newCampus()])} data-testid="button-add-campus">Add another campus</Button>}
  </div>;
}

/** Codes, progress and editable details for a survey that is still open. */
export function CampusProgress({ token, waveId, campuses, active, locked, onChanged }: { token: string | null; waveId: string; campuses: CampusMeta[]; active: boolean; locked: boolean; onChanged: () => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  const [editing, setEditing] = useState<CampusMeta | null>(null);
  const [draft, setDraft] = useState({ name: "", adults: "", leaderName: "", leaderEmail: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setBusy(true); setError(null);
    try {
      await churchApiRequest(token, "PATCH", `/api/waves/${waveId}/campuses/${editing.id}`, {
        name: draft.name, leaderName: draft.leaderName, leaderEmail: draft.leaderEmail, ...(locked ? {} : { adults: Number(draft.adults) }),
      });
      setEditing(null); onChanged();
    } catch (err) { setError(readableError(err)); } finally { setBusy(false); }
  }
  return <section className="space-y-3" aria-labelledby="campus-codes-title" data-testid="campus-progress">
    <div><h3 id="campus-codes-title" className="text-sm font-semibold">Campus codes and progress</h3>
      <p className="mt-1 text-sm text-muted-foreground">Give each campus only its own code. {active ? "All campuses close together." : "The codes start working when you activate the survey."} A campus needs at least {CAMPUS_MIN_RESPONSES} responses for its own report. To protect a smaller campus, another campus's report is occasionally withheld too.</p></div>
    <ul className="divide-y rounded-lg border">{campuses.map((c) => <li key={c.id} className="p-3 space-y-3" data-testid={`campus-row-${c.name}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0"><p className="font-medium">{c.name}</p>
          <p className="text-xs text-muted-foreground">{c.adults.toLocaleString()} adults{c.leaderName ? ` · ${c.leaderName}` : ""}{c.debriefPurchased ? " · campus debrief included" : ""}</p>
          <p className="text-sm mt-1">{c.count} {c.count === 1 ? "response" : "responses"}{c.count < CAMPUS_MIN_RESPONSES ? ` · ${CAMPUS_MIN_RESPONSES - c.count} more for a campus report` : " · enough for a campus report"}</p></div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-lg tracking-widest" data-testid={`campus-code-${c.name}`}>{c.joinCode}</span>
          <Button size="sm" variant="outline" disabled={!active} onClick={async () => { try { await navigator.clipboard.writeText(c.joinCode ?? ""); setCopied(c.id); } catch { setError("Copy the code shown here manually."); } }}>{copied === c.id ? "Copied" : "Copy code"}</Button>
          <Button size="sm" variant="ghost" onClick={() => { setEditing(c); setError(null); setDraft({ name: c.name, adults: String(c.adults), leaderName: c.leaderName ?? "", leaderEmail: c.leaderEmail ?? "" }); }}>Edit</Button>
        </div>
      </div>
      {editing?.id === c.id && <form onSubmit={save} className="grid gap-3 rounded-md bg-muted/30 p-3 sm:grid-cols-2">
        <div className="space-y-1.5"><Label htmlFor="edit-campus-name">Campus name</Label><Input id="edit-campus-name" required maxLength={80} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor="edit-campus-adults">Adults (16+){locked ? " · locked after the first response" : ""}</Label><Input id="edit-campus-adults" type="number" min={1} required disabled={locked} value={draft.adults} onChange={(e) => setDraft({ ...draft, adults: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor="edit-campus-leader">Campus leader</Label><Input id="edit-campus-leader" value={draft.leaderName} onChange={(e) => setDraft({ ...draft, leaderName: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor="edit-campus-email">Leader's email</Label><Input id="edit-campus-email" type="email" value={draft.leaderEmail} onChange={(e) => setDraft({ ...draft, leaderEmail: e.target.value })} /></div>
        <div className="flex gap-2"><Button size="sm" type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button><Button size="sm" type="button" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button></div>
      </form>}
    </li>)}</ul>
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
  </section>;
}

async function openCampusPdf(token: string | null, waveId: string, id: string, kind: "report" | "comments" | "wordcloud") {
  const tab = window.open("", "_blank"); // before the request, or Safari blocks it
  try {
    const { url } = await (await churchApiRequest(token, "GET", `/api/waves/${waveId}/campuses/${id}/pdf-link?kind=${kind}`)).json();
    const API_BASE = "__PORT_5000__".startsWith("__") ? "" : "__PORT_5000__";
    const full = new URL(`${API_BASE}${url}`, window.location.href).toString();
    if (tab && !tab.closed) tab.location.href = full; else window.location.href = full;
  } catch (err) { tab?.close(); throw err; }
}

/** Campus reports for a closed survey. */
export function CampusReports({ token, waveId, campuses }: { token: string | null; waveId: string; campuses: CampusMeta[] }) {
  const [error, setError] = useState<string | null>(null);
  const [booking, setBooking] = useState<{ campusDebriefUrl?: string | null; supportEmail?: string } | null>(null);
  const needsBooking = campuses.some((c) => c.debriefPurchased && c.reportStatus === "reported" && !c.debriefBookedAt && !c.debriefCompletedAt);
  useEffect(() => {
    if (needsBooking) churchApiRequest(token, "GET", "/api/config/booking").then((r) => r.json()).then(setBooking).catch(() => setBooking({}));
  }, [needsBooking, token]);
  const open = (id: string, kind: "report" | "comments" | "wordcloud") => { setError(null); openCampusPdf(token, waveId, id, kind).catch((e) => setError(readableError(e))); };
  return <section className="border-t pt-4 space-y-3" aria-label="Campus reports" data-testid={`campus-reports-${waveId}`}>
    <h3 className="text-sm font-semibold">{campuses.length === 1 ? "Your campus report" : "Campus reports"}</h3>
    <ul className="divide-y rounded-lg border">{campuses.map((c) => <li key={c.id} className="p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2"><p className="font-medium">{c.name}</p><span className="text-xs text-muted-foreground">{c.count} responses</span></div>
      {c.reportStatus === "reported" ? <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={!c.hasReportPdf} onClick={() => open(c.id, "report")}>Campus Report (PDF)</Button>
        <Button size="sm" variant="outline" disabled={!c.hasCommentsReportPdf} onClick={() => open(c.id, "comments")}>Comments Report (PDF)</Button>
        <Button size="sm" variant="outline" disabled={!c.hasCommentsReportPdf} onClick={() => open(c.id, "wordcloud")}>Comments Wordcloud (PDF)</Button>
      </div> : c.reportStatus && <p className="text-sm text-muted-foreground">{CAMPUS_STATUS_TEXT[c.reportStatus]}</p>}
      {c.debriefPurchased && c.reportStatus === "reported" && <p className="text-sm">{c.debriefCompletedAt ? "Campus debrief completed." : c.debriefBookedAt ? `Campus debrief booked for ${new Date(c.debriefBookedAt + "T12:00:00").toLocaleDateString()}.`
        : booking?.campusDebriefUrl ? <a className="underline underline-offset-4" href={booking.campusDebriefUrl} target="_blank" rel="noopener noreferrer">Book your one-hour campus debrief</a>
        : <>To book your one-hour campus debrief, write to <a className="underline underline-offset-4" href="mailto:admin@jesusjourney.life">admin@jesusjourney.life</a>.</>}</p>}
    </li>)}</ul>
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
  </section>;
}

/** Everything a campus leader sees: their own campus and the overall church report. */
export function CampusLeaderPanel({ token, waves, loading, loadError, onRetry, onViewReport, onDownloadReport, downloadError }: {
  token: string | null; waves: WaveWithMeta[]; loading: boolean; loadError: string | null; onRetry: () => void;
  onViewReport: (w: WaveWithMeta) => void; onDownloadReport: (w: WaveWithMeta) => void; downloadError: string | null;
}) {
  const [password, setPassword] = useState({ current: "", next: "" });
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  async function changePassword(e: React.FormEvent) {
    e.preventDefault(); setNotice(null);
    try {
      await churchApiRequest(token, "POST", "/api/churches/me/password", { currentPassword: password.current, newPassword: password.next });
      setPassword({ current: "", next: "" }); setNotice({ ok: true, text: "Your password has been changed." });
    } catch (err) { setNotice({ ok: false, text: readableError(err) }); }
  }
  const mine = waves.flatMap((w) => (w.campuses ?? []).map((c) => ({ w, c }))).sort((a, b) => (Date.parse(b.w.createdAt ?? "") || 0) - (Date.parse(a.w.createdAt ?? "") || 0));
  return <div className="space-y-6" data-testid="campus-leader-dashboard">
    <div><h1 className="font-serif text-2xl font-semibold">{mine[0] ? `Your campus: ${mine[0].c.name}` : "Your campus"}</h1>
      <p className="mt-1 text-sm text-muted-foreground">You can see your own campus's progress and reports, and the overall church report. You will not see other campuses' reports or anyone's individual answers.</p></div>
    {loading && !waves.length && <p role="status">Loading your campus…</p>}
    {loadError && <Alert variant="destructive"><AlertDescription className="space-y-2"><p>{loadError}</p><Button size="sm" variant="outline" onClick={onRetry}>Try again</Button></AlertDescription></Alert>}
    {downloadError && <Alert variant="destructive"><AlertDescription>{downloadError}</AlertDescription></Alert>}
    {!loading && !loadError && !mine.length && <p className="rounded-lg border p-4 text-sm text-muted-foreground">Your campus is not part of a survey yet. It will appear here when your church purchases one.</p>}
    {mine.map(({ w, c }) => <Card key={w.id}><CardHeader className="pb-3"><div className="flex flex-wrap items-center justify-between gap-2"><CardTitle className="text-base font-serif">{w.label}</CardTitle>
      <Badge variant={w.status === "closed" || w.status === "not_started" ? "secondary" : "default"}>{w.status === "closed" ? "Completed" : w.status === "not_started" ? "Not started" : w.paymentStatus === "paid" ? "Live" : "Awaiting payment"}</Badge></div></CardHeader>
      <CardContent className="space-y-4">
        {w.status === "closed" ? <>
          <div className="space-y-2"><h3 className="text-sm font-semibold">Overall church report</h3><div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!w.snapshot} onClick={() => onViewReport(w)}>View report summary</Button>
            <Button size="sm" variant="outline" disabled={!(w.snapshot?.reportPdfPath || w.snapshot?.hasReportPdf)} onClick={() => onDownloadReport(w)}>Church Report (PDF)</Button></div></div>
          <CampusReports token={token} waveId={w.id} campuses={[c]} />
        </> : c.joinCode && <div className="space-y-2">
          <p className="text-xs uppercase tracking-wide text-muted-foreground">Your campus code</p><p className="font-mono text-xl tracking-widest">{c.joinCode}</p>
          <p className="text-sm">{c.count} {c.count === 1 ? "response" : "responses"} so far. {c.count < CAMPUS_MIN_RESPONSES ? `${CAMPUS_MIN_RESPONSES - c.count} more are needed for your own campus report.` : "That is enough for your own campus report."}</p>
          <Button size="sm" variant="outline" onClick={onRetry} disabled={loading}>Refresh</Button></div>}
      </CardContent></Card>)}
    <details className="rounded-lg border p-4"><summary className="cursor-pointer text-sm font-medium">Change your password</summary>
      <form onSubmit={changePassword} className="mt-3 grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5"><Label htmlFor="cl-current">Current password</Label><Input id="cl-current" type="password" autoComplete="current-password" required value={password.current} onChange={(e) => setPassword({ ...password, current: e.target.value })} /></div>
        <div className="space-y-1.5"><Label htmlFor="cl-new">New password</Label><Input id="cl-new" type="password" autoComplete="new-password" minLength={8} required value={password.next} onChange={(e) => setPassword({ ...password, next: e.target.value })} /></div>
        <div><Button size="sm" type="submit">Change password</Button></div>
        {notice && <p role={notice.ok ? "status" : "alert"} className={`text-sm ${notice.ok ? "" : "text-destructive"}`}>{notice.text}</p>}
      </form></details>
  </div>;
}
