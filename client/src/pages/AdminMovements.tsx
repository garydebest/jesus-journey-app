import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { adminApiRequest, useAdminAuth } from "@/lib/adminAuth";
import { friendlyError } from "@/lib/friendlyError";
import { CHURCH_STATUS, CYCLE_STATUS, cycleDates, money, openInTab } from "@/lib/movementText";
import { countryOptions, longDate, type CycleView, type MovementView } from "@shared/movements";
import type { TrainingView } from "@shared/payouts";

type AdminMovement = MovementView & { facilitatorId: string | null; reportSaved: Record<string, boolean> };
interface Option { id: string; name: string }
const selectClass = "h-9 max-w-full rounded-md border border-input bg-background px-2 text-base md:text-sm";

/** Owner only. The server refuses everyone else. */
export function AdminMovements() {
  const { token } = useAdminAuth(), [, setLocation] = useLocation();
  const [list, setList] = useState<AdminMovement[] | null>(null), [churches, setChurches] = useState<Option[]>([]), [facilitators, setFacilitators] = useState<Option[]>([]);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const get = useCallback((url: string) => adminApiRequest(token, "GET", url).then((r) => r.json()), [token]);
  const load = useCallback(async () => {
    try {
      const [m, c, f] = await Promise.all([get("/api/admin/movements"), get("/api/admin/churches"), get("/api/admin/facilitators")]);
      setList(m.movements); setFacilitators(f.facilitators);
      setChurches((c.churches as any[]).filter((x) => !x.isDemo && !String(x.primaryContactEmail).startsWith("legacy+")).map((x) => ({ id: x.id, name: x.name })).sort((a, b) => a.name.localeCompare(b.name)));
    } catch (e) { setError(friendlyError(e)); }
  }, [get]);
  useEffect(() => { if (!token) setLocation("/admin/login"); else void load(); }, [token, load, setLocation]);
  const run = async (method: string, url: string, body?: unknown, ask?: string) => {
    if (ask && !window.confirm(ask)) return false;
    setBusy(true); setError(null); setNotice(null);
    try { const r = await (await adminApiRequest(token, method, url, body)).json(); await load(); setNotice(r.detail ?? "Saved."); return true; } catch (e) { setError(friendlyError(e)); return false; } finally { setBusy(false); }
  };
  const taken = new Set(list?.flatMap((m) => m.churches.filter((c) => c.status !== "awaiting_confirmation").map((c) => c.churchId)) ?? []);
  return <div className="min-h-screen bg-background">
    <header className="border-b"><div className="max-w-5xl mx-auto px-4 py-4 flex items-center justify-between gap-3"><h1 className="text-lg font-semibold">Movements</h1><Button variant="outline" size="sm" onClick={() => setLocation("/admin")}>Back to churches</Button></div></header>
    <main className="max-w-5xl mx-auto px-4 py-8 space-y-6">
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && <Alert><AlertDescription role="status">{notice}</AlertDescription></Alert>}
      <NewPilot busy={busy} run={run} />
      {!list && !error && <p className="text-sm text-muted-foreground">Loading movements...</p>}
      {list?.length === 0 && <p className="text-sm text-muted-foreground">No movements have signed up yet. They sign up at {window.location.origin}/#/movement/signup.</p>}
      {list?.map((m) => <Card key={m.id} data-testid={`admin-movement-${m.id}`}>
        <CardHeader><CardTitle className="text-lg break-words">{m.name}</CardTitle><CardDescription className="break-words">{m.leaderName} · {m.leaderEmail} · expects {m.expectedChurches} churches</CardDescription></CardHeader>
        <CardContent className="space-y-6 text-sm">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <span>Code: <strong className="font-mono">{m.code ?? "after setup payment"}</strong></span>
            {m.code && <Button variant="outline" size="sm" disabled={busy} onClick={() => run("POST", `/api/admin/movements/${m.id}/code`, {}, "Replace this code? The old one will stop working.")}>Replace code</Button>}
            <label className="flex flex-wrap items-center gap-2">Facilitator
              <select className={selectClass} disabled={busy} value={m.facilitatorId ?? ""} onChange={(e) => run("PATCH", `/api/admin/movements/${m.id}/facilitator`, { adminId: e.target.value || null }, "Change the facilitator for this movement? The new facilitator will see the reports and comments of its churches that have no other facilitator.")}>
                <option value="">Not assigned</option>{facilitators.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>
          </div>
          <ChangeLeader m={m} busy={busy} run={run} />
          {[...m.cycles].reverse().map((c) => <AdminCycle key={c.id} c={c} saved={m.reportSaved[c.id]} busy={busy} run={run} onPdf={(kind) => { setError(null); openInTab(async () => (await get(`/api/admin/movements/cycles/${c.id}/pdf-link?kind=${kind}`)).url).catch((e) => setError(friendlyError(e))); }} />)}
          <section className="space-y-2"><h2 className="font-semibold">Churches</h2>
            {m.churches.length ? <ul className="divide-y">{m.churches.map((c) => <li key={c.churchId} className="py-2 flex flex-wrap items-center justify-between gap-2"><span className="min-w-0 break-words">{c.name}: {CHURCH_STATUS[c.status].toLowerCase()}{c.responses !== null && `, ${c.responses} responses`}</span>
              <span className="flex gap-2">{c.status === "awaiting_confirmation" && <Button variant="outline" size="sm" disabled={busy} onClick={() => run("POST", `/api/admin/movements/${m.id}/churches`, { churchId: c.churchId })}>Send the email again</Button>}
                {c.removable && <Button variant="ghost" size="sm" disabled={busy} aria-label={`Remove ${c.name}`} onClick={() => run("DELETE", `/api/admin/movements/${m.id}/churches/${c.churchId}`, undefined, `Remove ${c.name} from ${m.name}?`)}>Remove</Button>}</span></li>)}</ul> : <p className="text-muted-foreground">No churches yet.</p>}
            {m.cycles.some((c) => c.status === "open" || c.status === "pilot") && <AddChurch options={churches.filter((c) => !taken.has(c.id) && !m.churches.some((x) => x.churchId === c.id))} busy={busy} onAdd={(id) => run("POST", `/api/admin/movements/${m.id}/churches`, { churchId: id })} />}
          </section>
          {m.training && m.code && <AdminTraining t={m.training} url={`/api/admin/movements/${m.id}`} name={m.name} options={facilitators} busy={busy} run={run} />}
        </CardContent></Card>)}
    </main></div>;
}

function ChangeLeader({ m, busy, run }: { m: AdminMovement; busy: boolean; run: (method: string, url: string, body?: unknown, ask?: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false), [leaderName, setName] = useState(""), [leaderEmail, setEmail] = useState("");
  if (!open) return <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Change leader</Button>;
  return <form className="flex flex-wrap items-end gap-2" onSubmit={async (e) => { e.preventDefault(); if (await run("PATCH", `/api/admin/movements/${m.id}/leader`, { leaderName, leaderEmail }, `Make ${leaderEmail} the leader of ${m.name}? ${m.leaderName} will no longer be able to sign in.`)) { setOpen(false); setName(""); setEmail(""); } }}>
    <label className="space-y-1">New leader's name<input className={`${selectClass} block`} required value={leaderName} onChange={(e) => setName(e.target.value)} /></label>
    <label className="space-y-1">New leader's email<input type="email" className={`${selectClass} block`} required value={leaderEmail} onChange={(e) => setEmail(e.target.value)} /></label>
    <Button size="sm" type="submit" disabled={busy}>Save leader</Button><Button size="sm" type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
    <p className="w-full text-xs text-muted-foreground">The code, churches and results stay the same.</p>
  </form>;
}

const EMPTY_PILOT = { name: "", country: "CA", leaderName: "", leaderEmail: "", expectedChurches: "" };
function NewPilot({ busy, run }: { busy: boolean; run: (method: string, url: string, body?: unknown, ask?: string) => Promise<boolean> }) {
  const [f, setF] = useState(EMPTY_PILOT), [open, setOpen] = useState(false), countries = useMemo(countryOptions, []);
  const input = (k: keyof typeof f, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => <label className="space-y-1 block">{label}<input className={`${selectClass} w-full`} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} required data-testid={`input-pilot-${k}`} {...props} /></label>;
  if (!open) return <Button variant="outline" onClick={() => setOpen(true)} data-testid="button-new-pilot">Start a movement pilot</Button>;
  return <Card><CardHeader><CardTitle className="text-lg">Start a movement pilot</CardTitle><CardDescription>The movement gets its code now and pays the setup fee later. Agree this with its leader first, because pilot participants are told their totals are added to this movement's results.</CardDescription></CardHeader>
    <CardContent><form className="grid gap-4 text-sm sm:grid-cols-2" onSubmit={async (e) => { e.preventDefault(); if (await run("POST", "/api/admin/movements", f)) { setF(EMPTY_PILOT); setOpen(false); } }} data-testid="form-new-pilot">
      {input("name", "Movement or network name", { maxLength: 120 })}
      <label className="space-y-1 block">Head office country<select className={`${selectClass} w-full`} value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })}>{countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</select></label>
      {input("leaderName", "Movement leader's name")}{input("leaderEmail", "Leader's email", { type: "email" })}
      {input("expectedChurches", "Churches expected in the whole movement", { type: "number", min: 3, max: 5000 })}
      <div className="flex items-end gap-2"><Button type="submit" disabled={busy}>Create and send the code</Button><Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button></div>
    </form></CardContent></Card>;
}

function AddChurch({ options, busy, onAdd }: { options: Option[]; busy: boolean; onAdd: (id: string) => void }) {
  const [id, setId] = useState("");
  return <div className="space-y-1 pt-2"><div className="flex flex-wrap gap-2"><select aria-label="Existing church to connect" className={selectClass} value={id} onChange={(e) => setId(e.target.value)}><option value="">Choose an existing church</option>{options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
    <Button size="sm" disabled={!id || busy} onClick={() => { onAdd(id); setId(""); }}>Send confirmation email</Button></div><p className="text-xs text-muted-foreground">The church is connected only after its account holder confirms.</p></div>;
}

function AdminTraining({ t, url, name, options, busy, run }: { t: TrainingView; url: string; name: string; options: Option[]; busy: boolean; run: (method: string, url: string, body?: unknown, ask?: string) => void }) {
  const [id, setId] = useState(""), [ready, setReady] = useState(false), [day, setDay] = useState("");
  return <section className="space-y-3"><h2 className="font-semibold">Movement's own facilitators</h2>
    {t.sessions.map((s) => <div key={s.id} className="flex flex-wrap items-center gap-2"><span>Training for {s.people} paid {longDate(s.paidAt.slice(0, 10))}{s.heldOn && `, held ${longDate(s.heldOn)}`}.</span>
      {s.heldOn ? <Button variant="ghost" size="sm" disabled={busy} onClick={() => run("PATCH", `${url}/trainings/${s.id}`, { heldOn: null })}>Undo</Button> : <><input type="date" aria-label="Date the training was held" className={selectClass} value={day} onChange={(e) => setDay(e.target.value)} /><Button variant="outline" size="sm" disabled={busy || !day} onClick={() => run("PATCH", `${url}/trainings/${s.id}`, { heldOn: day })}>Record session as held</Button></>}</div>)}
    {t.facilitators.length > 0 && <ul className="divide-y">{t.facilitators.map((f) => <li key={f.id} className="py-2 flex items-center justify-between gap-2"><span>{f.name}</span><Button variant="ghost" size="sm" disabled={busy} aria-label={`Remove ${f.name}`} onClick={() => run("DELETE", `${url}/facilitators/${f.id}`, undefined, `Remove ${f.name} as a facilitator provided by ${name}? Future debriefs will count as your own facilitator's, at $300 each. Reassign their churches if needed.`)}>Remove</Button></li>)}</ul>}
    <div className="flex flex-wrap items-center gap-3"><select aria-label="Facilitator provided by the movement" className={selectClass} value={id} onChange={(e) => setId(e.target.value)}><option value="">Choose a facilitator</option>{options.filter((o) => !t.facilitators.some((f) => f.id === o.id)).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
      <label className="flex items-center gap-2"><input type="checkbox" checked={ready} onChange={(e) => setReady(e.target.checked)} /> Trained, and confidentiality agreement signed</label>
      <Button size="sm" disabled={busy || !id || !ready} onClick={() => { run("POST", `${url}/facilitators`, { adminId: id }); setId(""); setReady(false); }}>Add</Button></div>
    <p className="text-xs text-muted-foreground">Invite the person from My account first. For their churches, the movement is paid instead of the facilitator.</p>
  </section>;
}

function AdminCycle({ c, saved, busy, run, onPdf }: { c: CycleView; saved: boolean; busy: boolean; run: (method: string, url: string, body?: unknown, ask?: string) => void; onPdf: (kind: string) => void }) {
  const url = `/api/admin/movements/cycles/${c.id}`, [date, setDate] = useState(c.debriefBookedAt ?? "");
  useEffect(() => setDate(c.debriefBookedAt ?? ""), [c.debriefBookedAt]);
  const act = (label: string, path: string, ask?: string) => <Button variant="outline" size="sm" disabled={busy} onClick={() => run("POST", `${url}/${path}`, {}, ask)}>{label}</Button>;
  return <section className="rounded-lg border p-4 space-y-3">
    <div className="flex flex-wrap items-center gap-2"><h2 className="font-semibold">Cycle {c.number}</h2><Badge variant="secondary">{CYCLE_STATUS[c.status]}</Badge><span className="text-muted-foreground">{cycleDates(c)}{c.extended ? " (extended)" : ""}</span></div>
    <p>{c.signedUp} signed up, {c.finished} finished, {c.responses.toLocaleString("en-US")} responses. Setup {money(c.setupCents, c.currency)}.{c.balanceCents !== null && ` Balance ${c.balanceCents ? `${money(c.balanceCents, c.currency)}, ${c.balancePaid ? "paid" : "not paid"}` : "none"}.`}{c.refundedCents !== null && ` Refunded ${money(c.refundedCents, c.currency)}.`}</p>
    <div className="flex flex-wrap gap-2">
      {c.status === "pending_payment" && c.number === 1 && act("Start as a pilot", "pilot", "Send this movement its code now, before it pays? Only do this once its leader has agreed to a pilot.")}
      {(c.status === "pending_payment" || c.status === "pilot") && act("Record setup as paid outside Stripe", "setup-paid", c.status === "pilot" ? "Record the setup fee as paid and start the full cycle?" : "Record the setup fee as paid and send the movement its code?")}
      {c.status === "ended" && <>{act("Check for payment now", "update")}{saved && act("Record balance as paid outside Stripe", "balance-paid", "Record the balance as paid? The leader will see the report, and any open Stripe invoice will be voided.")}</>}
      {c.status === "refund_requested" && act("Record refund as made", "refunded", "Only do this after you have made the refund in Stripe.")}
      {saved && [["report", "Movement report"], ["review", "Survey Review"], ["themes", "Comment themes"], ["facilitator", "Facilitator's Report"]].map(([k, label]) => <Button key={k} variant="outline" size="sm" onClick={() => onPdf(k)}>{label}</Button>)}
    </div>
    {c.status === "released" && <div className="flex flex-wrap items-center gap-2"><label className="flex items-center gap-2">Debrief date <input type="date" className={selectClass} value={date} onChange={(e) => setDate(e.target.value)} /></label>
      <Button variant="outline" size="sm" disabled={busy || date === (c.debriefBookedAt ?? "")} onClick={() => run("PATCH", `${url}/debrief`, { bookedAt: date || null })}>Save date</Button>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => run("PATCH", `${url}/debrief`, { completed: !c.debriefCompletedAt })}>{c.debriefCompletedAt ? `Completed ${longDate(c.debriefCompletedAt.slice(0, 10))}. Undo` : "Mark debrief complete"}</Button></div>}
  </section>;
}
