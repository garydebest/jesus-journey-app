import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { JJLogo, JJBrandLockup } from "@/lib/logo";
import { requestWithRetry, responseError } from "@/lib/apiTransport";
import { JOURNEY_RESOURCES } from "@/lib/journeyResources";
import { friendlyError } from "@/lib/friendlyError";
import { CHURCH_STATUS, CYCLE_STATUS, INVOICE_STATUS, balanceRows, cycleDates, money, openInTab } from "@/lib/movementText";
import { countryOptions, cycleEnd, longDate, type CycleView, type MovementFees, type MovementView } from "@shared/movements";
import { TRAINING_MAX_PEOPLE, monthName, trainingPrice, type TrainingView } from "@shared/payouts";

const API_BASE = "__PORT_5000__".startsWith("__") ? "" : "__PORT_5000__";
class SignedOut extends Error {}
async function api(token: string | null, method: string, url: string, body?: unknown): Promise<any> {
  const res = await requestWithRetry(`${API_BASE}${url}`, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401 && token) throw new SignedOut("You were signed out. Please sign in again to continue.");
  if (!res.ok) throw await responseError(res);
  return res.json();
}
const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-base md:text-sm";
const todayIso = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10); };

function BalanceTable({ fees, currency }: { fees: MovementFees; currency: string }) {
  return <table className="w-full text-sm"><caption className="text-left text-muted-foreground pb-1">Balance at the end of the cycle, by churches signed up</caption>
    <tbody>{balanceRows(fees, currency).map(([label, amount]) => <tr key={label} className="border-t"><th scope="row" className="py-1.5 text-left font-normal">{label}</th><td className="py-1.5 text-right font-medium">{amount}</td></tr>)}</tbody></table>;
}

type Mode = "login" | "signup" | "forgot";
export function MovementApp({ initialMode = "login" }: { initialMode?: Mode }) {
  // Held in memory only, like church and Admin sign-ins.
  const [token, setToken] = useState<string | null>(null), [mode, setMode] = useState<Mode>(initialMode), [notice, setNotice] = useState<string | null>(() => {
    const c = new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("checkout");
    return c === "training" ? "Thank you. Your training is paid for, and we will write to you to arrange a date." : c === "success" ? "Thank you. Sign in to see your movement code." : c === "cancelled" ? "No payment was taken. Sign in to try again when you are ready." : null;
  });
  if (token) return <Dashboard token={token} onSignedOut={(message) => { setToken(null); setMode("login"); setNotice(message ?? null); }} />;
  return <Auth key={mode} mode={mode} notice={notice} setMode={(m) => { setMode(m); setNotice(null); }} onToken={setToken} />;
}

function Auth({ mode, notice, setMode, onToken }: { mode: Mode; notice: string | null; setMode: (m: Mode) => void; onToken: (t: string) => void }) {
  const [, setLocation] = useLocation();
  const [f, setF] = useState({ name: "", country: "", leaderName: "", leaderEmail: "", password: "", expectedChurches: "", startsOn: todayIso(), pilotCode: "" });
  const [price, setPrice] = useState<{ country: string; fees: MovementFees; currency: string } | null>(null);
  const [error, setError] = useState<string | null>(null), [sent, setSent] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const countries = useMemo(countryOptions, []);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF((x) => ({ ...x, [k]: e.target.value }));
  useEffect(() => {
    if (!f.country) return;
    let live = true;
    api(null, "GET", `/api/movement/fees?country=${f.country}`).then((j) => { if (live) setPrice({ country: f.country, ...j }); }).catch((e) => { if (live) setError(friendlyError(e)); });
    return () => { live = false; };
  }, [f.country]);
  const shown = price?.country === f.country ? price : null;
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setError(null); setSent(null); setBusy(true);
    try {
      if (mode === "forgot") setSent((await api(null, "POST", "/api/movement/forgot-password", { email: f.leaderEmail })).message);
      else if (mode === "login") onToken((await api(null, "POST", "/api/movement/login", { email: f.leaderEmail, password: f.password })).token);
      else {
        const { token, movement, message } = await api(null, "POST", "/api/movement/signup", f);
        if (!token) { setSent(message); return; }
        try {
          const { checkoutUrl } = await api(token, "POST", `/api/movement/cycles/${movement.cycles[0].id}/checkout`, {});
          if (checkoutUrl) { window.location.href = checkoutUrl; return; }
        } catch { /* the account exists; its dashboard offers payment again */ }
        onToken(token);
      }
    } catch (err) { setError(friendlyError(err)); } finally { setBusy(false); }
  }
  const field = (id: keyof typeof f, label: string, props: React.ComponentProps<typeof Input> = {}) => <div className="space-y-1.5"><Label htmlFor={`m-${id}`}>{label}</Label><Input id={`m-${id}`} value={f[id]} onChange={set(id)} required data-testid={`input-movement-${id}`} {...props} /></div>;
  const link = "text-primary underline underline-offset-2";
  return (
    <main className="min-h-screen flex items-center justify-center bg-background px-4 py-12">
      <div className={`w-full ${mode === "signup" ? "max-w-lg" : "max-w-md"}`}>
        <div className="flex flex-col items-center gap-2 mb-8"><JJLogo className="h-10 w-16" /><p className="text-xl font-semibold tracking-tight">Jesus Journey</p><p className="text-sm text-muted-foreground">For movements and networks</p></div>
        <Card>
          <CardHeader>
            <CardTitle className="text-lg" role="heading" aria-level={1}>{mode === "signup" ? "Set up your movement" : mode === "forgot" ? "Reset your password" : "Movement sign in"}</CardTitle>
            <CardDescription>{mode === "signup" ? "For three or more churches. Each church signs up, pays the standard price and receives its own reports. Your movement receives one combined report." : mode === "forgot" ? "Enter the email you sign in with." : "This is for movement leaders. Churches have their own sign-in."}</CardDescription>
          </CardHeader>
          <CardContent>
            {notice && <Alert className="mb-5" data-testid="alert-movement-notice"><AlertDescription>{notice}</AlertDescription></Alert>}
            <form onSubmit={submit} className="space-y-4" data-testid="form-movement">
              {mode === "signup" && <>
                {field("name", "Movement or network name", { maxLength: 120 })}
                <div className="space-y-1.5"><Label htmlFor="m-country">Head office country</Label>
                  <select id="m-country" className={selectClass} value={f.country} onChange={set("country")} required data-testid="select-movement-country"><option value="">Choose a country</option>{countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</select></div>
                {field("leaderName", "Movement leader's name", { autoComplete: "name" })}
              </>}
              {field("leaderEmail", "Email", { type: "email", autoComplete: "username" })}
              {mode !== "forgot" && field("password", mode === "signup" ? "Password (at least 8 characters)" : "Password", { type: "password", autoComplete: mode === "signup" ? "new-password" : "current-password", minLength: mode === "signup" ? 8 : undefined })}
              {mode === "signup" && <>
                <div className="grid gap-4 sm:grid-cols-2">
                  {field("expectedChurches", "Churches you expect", { type: "number", min: 3, max: 5000, inputMode: "numeric" })}
                  {field("startsOn", "Cycle start date", { type: "date", min: todayIso() })}
                </div>
                <div>{field("pilotCode", "Movement code from a pilot (optional)", { required: false, maxLength: 40, placeholder: "MOVE-", autoCapitalize: "characters", autoComplete: "off" })}
                  <p className="mt-1.5 text-xs text-muted-foreground">If some of your churches have already taken part, enter their code. Your movement keeps the same code and pilot churches.</p></div>
                {f.startsOn && !f.pilotCode.trim() && <p className="text-xs text-muted-foreground leading-relaxed">Your first cycle runs for 12 months, to {longDate(cycleEnd(f.startsOn, 12))}. Later cycles run for 24 months. At least three churches must finish for a movement report.</p>}
                <p className="text-xs text-muted-foreground leading-relaxed" data-testid="text-movement-size-note">Your price depends on the number of churches, not their size. Each church chooses its own size when it pays: its average attendance aged 16+, plus 50%. For example, 100 becomes 150.</p>
                {shown && !f.pilotCode.trim() && <div className="rounded-lg border bg-muted/40 p-4 space-y-3" data-testid="movement-price">
                  <p className="flex justify-between gap-3 text-sm font-semibold"><span>Setup fee, due today</span><span>{money(shown.fees.setup * 100, shown.currency)}</span></p>
                  <BalanceTable fees={shown.fees} currency={shown.currency} />
                  <p className="text-xs text-muted-foreground">Any tax is added at checkout. Includes a two-hour debrief for movement leaders.</p>
                </div>}
              </>}
              {error && <Alert variant="destructive" data-testid="alert-movement-error"><AlertDescription>{error}</AlertDescription></Alert>}
              {sent && <Alert><AlertDescription>{sent}</AlertDescription></Alert>}
              <Button type="submit" className="w-full" disabled={busy} data-testid="button-movement-submit">{busy ? "Please wait..." : mode === "signup" ? f.pilotCode.trim() ? "Continue with your pilot" : "Continue to payment" : mode === "forgot" ? "Email me a reset link" : "Sign in"}</Button>
            </form>
            <div className="mt-4 flex flex-col items-center gap-2 text-sm text-muted-foreground">
              {mode === "login" && <button className={link} onClick={() => setMode("forgot")}>Forgot password?</button>}
              {mode === "login" ? <button className={link} onClick={() => setMode("signup")} data-testid="link-movement-signup">Set up a new movement</button> : <button className={link} onClick={() => setMode("login")} data-testid="link-movement-signin">Back to movement sign in</button>}
            </div>
          </CardContent>
        </Card>
        <div className="mt-6 flex flex-col items-center gap-2 text-sm text-muted-foreground">
          <button className="underline underline-offset-2" onClick={() => setLocation("/church/login")}>Signing in for one church? Go to church sign-in</button>
          <a className="underline underline-offset-2" href="https://jesusjourney.life">Back to jesusjourney.life</a>
        </div>
      </div>
    </main>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return <Button type="button" variant="outline" size="sm" onClick={async () => {
    try { await navigator.clipboard.writeText(text); setState("copied"); } catch { setState("failed"); }
    setTimeout(() => setState("idle"), 2500);
  }}><span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Select and copy it by hand" : label}</span></Button>;
}
const Stat = ({ label, value }: { label: string; value: React.ReactNode }) => <div><dt className="text-xs text-muted-foreground">{label}</dt><dd className="text-lg font-semibold">{value}</dd></div>;

function Dashboard({ token, onSignedOut }: { token: string; onSignedOut: (message?: string) => void }) {
  const [view, setView] = useState<MovementView | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState<string | null>(null);
  const fail = useCallback((e: unknown) => { if (e instanceof SignedOut) onSignedOut(e.message); else setError(friendlyError(e)); }, [onSignedOut]);
  const load = useCallback(() => api(token, "GET", "/api/movement/me").then(setView).catch(fail), [token]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); window.addEventListener("focus", load); return () => window.removeEventListener("focus", load); }, [load]);
  useEffect(() => { window.scrollTo(0, 0); }, []);
  const run = async (key: string, fn: () => Promise<unknown>) => { setBusy(key); setError(null); try { await fn(); await load(); } catch (e) { fail(e); } finally { setBusy(null); } };
  const pay = (url: string) => run("pay", async () => { const { checkoutUrl } = await api(token, "POST", url, {}); if (checkoutUrl) window.location.href = checkoutUrl; });
  if (!view) return <main className="min-h-screen grid place-items-center bg-background p-6 text-sm text-muted-foreground">{error ? <div className="space-y-3 text-center"><p>{error}</p><Button variant="outline" onClick={() => { setError(null); void load(); }}>Try again</Button></div> : "Loading your movement..."}</main>;

  const cycles = [...view.cycles].reverse(), open = view.cycles.find((c) => c.status === "open" || c.status === "pilot");
  return (
    <div className="min-h-screen bg-background">
      <header className="border-b"><div className="max-w-4xl mx-auto px-4 py-4 flex items-center justify-between gap-4"><JJBrandLockup logoClassName="h-8 w-12" />
        <Button variant="outline" size="sm" onClick={() => { void api(token, "POST", "/api/movement/logout", {}).catch(() => {}); onSignedOut(); }} data-testid="button-movement-signout">Sign out</Button></div></header>
      <main className="max-w-4xl mx-auto px-4 py-8 space-y-6">
        <div><h1 className="text-xl font-semibold" data-testid="text-movement-name">{view.name}</h1><p className="text-sm text-muted-foreground mt-1">You can see which churches have taken part and how many people responded. You will not see any church's results.</p></div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}

        {cycles.map((c) => <CycleCard key={c.id} c={c} view={view} busy={busy} onPay={() => pay(`/api/movement/cycles/${c.id}/checkout`)}
          onExtend={() => run("extend", () => api(token, "POST", `/api/movement/cycles/${c.id}/extend`, {}))}
          onRefund={() => { if (window.confirm("Refund your setup fee? This cycle will end, and its combined totals will be deleted. Each church keeps its own reports.")) void run("refund", () => api(token, "POST", `/api/movement/cycles/${c.id}/refund`, {})); }}
          onPdf={(kind) => { setError(null); openInTab(async () => API_BASE + (await api(token, "GET", `/api/movement/cycles/${c.id}/pdf-link?kind=${kind}`)).url).catch(fail); }} />)}

        {view.canStartNextCycle && !view.cycles.some((c) => c.status === "pending_payment" || c.status === "pilot") && <Card><CardHeader><CardTitle className="text-lg">Start your next cycle</CardTitle><CardDescription>It runs for 24 months at the same prices. Your churches stay connected.</CardDescription></CardHeader>
          <CardContent><Button onClick={() => pay("/api/movement/cycles")} disabled={!!busy}>Pay the {money(view.fees.setup * 100, view.currency)} setup fee</Button></CardContent></Card>}

        {view.code && open && view.invitation && <Card data-testid="card-movement-code">
          <CardHeader><CardTitle className="text-lg">Invite your churches</CardTitle><CardDescription>Give this code to church leaders only. Participants use their own church's code.</CardDescription></CardHeader>
          <CardContent className="space-y-5">
            <div className="flex flex-wrap items-center gap-3"><span className="font-mono text-2xl font-semibold tracking-wider" data-testid="text-movement-code">{view.code}</span><CopyButton text={view.code} label="Copy code" /><CopyButton text={view.invitationUrl!} label="Copy invitation link" />
              <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => { if (window.confirm("Replace this code? The old code and invitation link will stop working. Churches that have joined stay connected.")) void run("code", () => api(token, "POST", "/api/movement/code", {})); }}>Replace code</Button></div>
            <details className="rounded-lg border p-4"><summary className="cursor-pointer text-sm font-medium">Invitation email you can copy</summary>
              <div className="mt-3 space-y-3 text-sm"><p><strong>Subject:</strong> {view.invitation.subject}</p><p className="whitespace-pre-wrap break-words text-muted-foreground leading-relaxed">{view.invitation.body}</p><CopyButton text={view.invitation.body} label="Copy email" /></div></details>
            <p className="text-sm text-muted-foreground leading-relaxed">If a church already has a Jesus Journey account, send its name to <a className="underline" href="mailto:admin@jesusjourney.life">admin@jesusjourney.life</a>. We will connect it after the church confirms.</p>
          </CardContent></Card>}

        {view.code && <Card data-testid="card-movement-churches"><CardHeader><CardTitle className="text-lg">Your churches</CardTitle><CardDescription>{view.churches.length ? `${view.churches.length} on your list. You expected ${view.expectedChurches}.` : "No churches have joined yet."}</CardDescription></CardHeader>
          {view.churches.length > 0 && <CardContent><ul className="divide-y">{view.churches.map((c) => <li key={c.churchId} className="py-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0"><p className="font-medium text-sm break-words">{c.name}</p><p className="text-sm text-muted-foreground">{CHURCH_STATUS[c.status]}{c.responses !== null && `, ${c.responses} responses`}</p></div>
            {c.removable && <Button variant="ghost" size="sm" disabled={!!busy} aria-label={`Remove ${c.name}`} onClick={() => { if (window.confirm(`Remove ${c.name} from your movement? Its account and its own survey are not affected.`)) void run("remove", () => api(token, "DELETE", `/api/movement/churches/${c.churchId}`)); }}>Remove</Button>}
          </li>)}</ul></CardContent>}</Card>}

        {view.code && view.training && view.cycles.some((c) => c.status !== "pending_payment" && c.status !== "pilot") && <TrainingCard t={view.training} currency={view.currency} busy={!!busy} onPay={(people) => run("training", async () => { const { checkoutUrl } = await api(token, "POST", "/api/movement/training", { people }); if (checkoutUrl) window.location.href = checkoutUrl; })} />}

        <Card><CardHeader><CardTitle className="text-lg">Leading Jesus Journey across your movement</CardTitle></CardHeader><CardContent className="space-y-4 text-sm leading-relaxed">
          <ol className="list-decimal pl-5 space-y-2">
            <li><strong>Choose your churches.</strong> You need at least three to finish.</li>
            <li><strong>Invite new churches.</strong> They enter your code when they sign up.</li>
            <li><strong>Tell us about existing churches.</strong> We will connect each one after it confirms.</li>
            <li><strong>Encourage early dates.</strong> A church must close its survey by the last day of the cycle to be included. Aim for every church to close at least one month earlier.</li>
            <li><strong>Follow progress here.</strong> You will see who has joined, who has finished and how many people responded.</li>
            <li><strong>Receive your report.</strong> When the cycle ends, pay any balance, download the report and book your debrief.</li>
          </ol>
          <div><h2 className="font-semibold">What to promise your churches</h2><ul className="mt-1 list-disc pl-5 space-y-1 text-muted-foreground">
            <li>Their own report belongs to them. You will not receive it from us. If you provide the facilitator, that person must keep each church's results confidential, including from you.</li>
            <li>Churches will not be compared or named in the results.</li>
            <li>Once a church closes its survey, its totals cannot be removed from that cycle.</li></ul></div>
          <a className="inline-block font-medium text-primary underline underline-offset-2" href={JOURNEY_RESOURCES.movementLeaderGuide.href} target="_blank" rel="noopener noreferrer">Movement Leader Guide (PDF)</a>
        </CardContent></Card>
      </main>
    </div>
  );
}

function TrainingCard({ t, currency, busy, onPay }: { t: TrainingView; currency: string; busy: boolean; onPay: (people: number) => void }) {
  const [people, setPeople] = useState(2), waiting = t.sessions.find((s) => !s.heldOn), fee = (n: number) => money(n * 100, currency);
  return <Card data-testid="card-training"><CardHeader><CardTitle className="text-lg">Your own facilitators</CardTitle><CardDescription>Optional. We can provide the facilitator for each church, or you can provide your own.</CardDescription></CardHeader>
    <CardContent className="space-y-4 text-sm leading-relaxed">
      <p>We train your facilitators in one three-hour online group session. It costs {fee(t.fees.base)} for up to two people and {fee(t.fees.extra)} for each additional person. We then pay your movement {fee(t.fees.credit)} for each church they serve, in the month after its debrief is completed.</p>
      <p className="text-muted-foreground">Each facilitator signs a confidentiality agreement and must not serve a church whose pastor they supervise. Any church may ask for someone from outside the movement.</p>
      {t.facilitators.length > 0 && <p><strong>Trained:</strong> {t.facilitators.map((f) => f.name).join(", ")}</p>}
      {waiting ? <p>Training for {waiting.people} {waiting.people === 1 ? "person" : "people"} is paid. We will write to you to arrange the date.</p> :
        <div className="flex flex-wrap items-center gap-3"><label className="flex items-center gap-2">People <select className="h-10 rounded-md border border-input bg-background px-3 text-base md:text-sm" value={people} onChange={(e) => setPeople(Number(e.target.value))} data-testid="select-training-people">{Array.from({ length: TRAINING_MAX_PEOPLE }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}</select></label>
          <Button variant="outline" disabled={busy} onClick={() => onPay(people)} data-testid="button-pay-training">Pay {fee(trainingPrice(t.fees, people))} plus any tax</Button></div>}
      {t.credits.length > 0 && <table className="w-full"><caption className="text-left font-medium pb-1">Payments to your movement</caption><tbody>{t.credits.map((c) => <tr key={c.month} className="border-t"><th scope="row" className="py-1.5 text-left font-normal">{monthName(c.month)}</th><td>{c.status === "draft" ? "Check your email to confirm" : c.status === "paid" ? INVOICE_STATUS.paid : "Being processed"}</td><td className="text-right">{money(c.totalCents, c.currency)}</td></tr>)}</tbody></table>}
    </CardContent></Card>;
}

function CycleCard({ c, view, busy, onPay, onExtend, onRefund, onPdf }: { c: CycleView; view: MovementView; busy: string | null; onPay: () => void; onExtend: () => void; onRefund: () => void; onPdf: (kind: "report" | "review" | "themes") => void }) {
  return <Card data-testid={`card-cycle-${c.number}`}>
    <CardHeader><div className="flex flex-wrap items-center justify-between gap-2"><CardTitle className="text-lg">Cycle {c.number}</CardTitle><Badge variant={c.status === "released" ? "default" : "secondary"}>{CYCLE_STATUS[c.status]}</Badge></div><CardDescription>{cycleDates(c)}{c.extended ? " (extended)" : ""}</CardDescription></CardHeader>
    <CardContent className="space-y-4 text-sm leading-relaxed">
      {c.status === "pending_payment" ? <><p>Pay the setup fee of {money(c.setupCents, c.currency)} plus any tax to receive your movement code.</p><Button onClick={onPay} disabled={!!busy} data-testid="button-pay-setup">{busy === "pay" ? "Please wait..." : "Pay the setup fee"}</Button></> : <>
        <dl className="grid grid-cols-3 gap-4"><Stat label="Signed up and paid" value={c.signedUp} /><Stat label="Finished" value={c.finished} /><Stat label="Responses" value={c.responses.toLocaleString("en-US")} /></dl>
        {c.status === "pilot" && <><p>Your pilot churches can sign up now with your code. When you are ready to invite the rest of your churches, pay the setup fee of {money(c.setupCents, c.currency)} plus any tax. Your cycle then runs for 12 months from that day, and your pilot churches count in your movement report.</p>
          <p className="text-muted-foreground">If the fee is not paid by {longDate(c.endsOn)}, the pilot ends and its combined totals are deleted. Each church keeps its own reports.</p>
          <Button onClick={onPay} disabled={!!busy} data-testid="button-pay-setup">{busy === "pay" ? "Please wait..." : "Pay the setup fee"}</Button></>}
        {c.status === "open" && <><p className="text-muted-foreground">{c.finished < 3 ? `${3 - c.finished} more ${3 - c.finished === 1 ? "church needs" : "churches need"} to finish before there can be a movement report.` : "Enough churches have finished for a movement report. It will be made when the cycle ends."}</p><details><summary className="cursor-pointer font-medium">What the balance will be</summary><div className="mt-2"><BalanceTable fees={view.fees} currency={view.currency} /></div></details></>}
        {c.status === "short" && <><p>A movement report needs at least three finished churches. {c.canExtend ? "You can extend this cycle once by six months, or have your setup fee refunded." : "You can have your setup fee refunded."} Each church keeps its own reports.</p>
          <div className="flex flex-wrap gap-2">{c.canExtend && <Button onClick={onExtend} disabled={!!busy} data-testid="button-extend">Extend by six months</Button>}<Button variant="outline" onClick={onRefund} disabled={!!busy} data-testid="button-refund">Refund my setup fee</Button></div></>}
        {c.status === "refund_requested" && <p>Your refund is being processed. We will email you when it is done.</p>}
        {c.status === "refunded" && <p>{money(c.refundedCents ?? c.setupCents, c.currency)} was refunded.</p>}
        {c.status === "ended" && (c.balanceCents ? <><p>Your movement report is ready. {c.churchCount} churches signed up, so the balance is {money(c.balanceCents, c.currency)} plus any tax. Your report will appear here once it is paid.</p>{c.invoiceUrl ? <Button asChild><a href={c.invoiceUrl} target="_blank" rel="noopener noreferrer" data-testid="link-pay-balance">View and pay invoice</a></Button> : <p className="text-muted-foreground">Your invoice is on its way by email.</p>}</> : <p>Your movement report is being prepared. We will email you when it is ready.</p>)}
        {c.status === "released" && <>
          <div className="flex flex-wrap gap-2"><Button onClick={() => onPdf("report")} data-testid="button-movement-report">Movement report</Button><Button variant="outline" onClick={() => onPdf("review")}>Survey Review</Button><Button variant="outline" onClick={() => onPdf("themes")}>Comment themes</Button></div>
          {c.debriefCompletedAt ? <p className="text-muted-foreground">Your debrief is complete.</p> : c.debriefBookedAt ? <p>Your debrief is booked for {longDate(c.debriefBookedAt)}.</p> : c.debriefUrl && <p><a className="font-medium text-primary underline underline-offset-2" href={c.debriefUrl} target="_blank" rel="noopener noreferrer">Book your two-hour debrief</a></p>}
        </>}
      </>}
    </CardContent></Card>;
}
