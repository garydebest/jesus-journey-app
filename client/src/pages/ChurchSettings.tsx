import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { JJBrandLockup } from "@/lib/logo";
import { useChurchAuth, churchApiRequest } from "@/lib/churchAuth";
import { ChurchMovementNotice } from "@/components/dashboard/ChurchMovementNotice";
import { friendlyError } from "@/lib/friendlyError";

function ChangePasswordCard({ token, isDemo }: { token: string; isDemo: boolean }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    if (next.length < 8) return setError("New password must be at least 8 characters.");
    if (next !== confirm) return setError("The two new passwords don't match.");
    setSaving(true);
    try {
      await churchApiRequest(token, "POST", "/api/churches/me/password", { currentPassword: current, newPassword: next });
      setSaved(true);
      setCurrent(""); setNext(""); setConfirm("");
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="mt-6" data-testid="card-change-password">
      <CardHeader>
        <CardTitle className="text-lg">Change password</CardTitle>
        <CardDescription>Choose a new password for your own sign-in. Your other signed-in devices will be signed out; other team members aren't affected.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4" data-testid="form-change-password">
          <div className="space-y-1.5">
            <Label htmlFor="pw-current">Current password</Label>
            <Input id="pw-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required disabled={isDemo} data-testid="input-current-password" />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="pw-new">New password</Label>
              <Input id="pw-new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={8} disabled={isDemo} data-testid="input-new-password" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pw-confirm">Confirm new password</Label>
              <Input id="pw-confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required disabled={isDemo} data-testid="input-confirm-password" />
            </div>
          </div>
          <p className="text-xs text-muted-foreground -mt-2">At least 8 characters.</p>
          {error && (
            <Alert variant="destructive" data-testid="alert-password-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {saved && !error && (
            <Alert data-testid="alert-password-saved">
              <AlertDescription>Your password has been changed.</AlertDescription>
            </Alert>
          )}
          <Button type="submit" disabled={saving || isDemo} data-testid="button-change-password">
            {saving ? "Saving..." : "Change password"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}


interface TeamMemberRow { id: string; name: string; email: string; status: "active" | "invited"; invitedAt: string; joinedAt: string | null; lastSignInAt: string | null; campusId?: string | null }
interface TeamInfo { holder: { name: string; email: string }; members: TeamMemberRow[]; campuses?: { id: string; name: string }[]; maxMembers: number; viewer: { role: "holder" | "member"; id?: string } }

const shortDate = (iso: string | null) => iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";

/** Who can sign in to this church account. Only the account holder can add or remove people. */
function TeamCard({ token, isDemo, hasCoordinator, onCoordinatorChanged }: { token: string; isDemo: boolean; hasCoordinator: boolean; onCoordinatorChanged: () => void }) {
  const [info, setInfo] = useState<TeamInfo | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [makeCoordinator, setMakeCoordinator] = useState(!hasCoordinator);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const load = () => churchApiRequest(token, "GET", "/api/churches/team").then((r) => r.json()).then(setInfo).catch((e) => setError(friendlyError(e)));
  useEffect(() => { void load(); }, [token]);
  useEffect(() => { setMakeCoordinator(!hasCoordinator); }, [hasCoordinator]);

  const [campusId, setCampusId] = useState("");
  const campusName = (id?: string | null) => info?.campuses?.find((c) => c.id === id)?.name;
  const isHolder = info?.viewer.role === "holder";
  const full = !!info && info.members.length >= info.maxMembers;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setNotice(null); setBusy(true);
    try {
      const res = await churchApiRequest(token, "POST", "/api/churches/team", { name, email, makeCoordinator: makeCoordinator && !campusId, campusId: campusId || undefined });
      const json = await res.json();
      setNotice(json.emailStatus === "sent"
        ? `Invite sent to ${email}. ${name.split(" ")[0] || "They"} will choose their own password from the email, then sign in with that address.`
        : `${name} was added, but the invite email couldn't be sent just now. Select Resend invite in a few minutes.`);
      setName(""); setEmail("");
      if (makeCoordinator) onCoordinatorChanged();
      await load();
    } catch (err) { setError(friendlyError(err)); } finally { setBusy(false); }
  }
  async function resend(m: TeamMemberRow) {
    setError(null); setNotice(null); setBusy(true);
    try {
      const json = await (await churchApiRequest(token, "POST", `/api/churches/team/${m.id}/resend`)).json();
      setNotice(json.emailStatus === "sent" ? `A new invite is on its way to ${m.email}. The earlier link no longer works.` : "The invite email couldn't be sent just now. Please try again in a few minutes.");
      await load();
    } catch (err) { setError(friendlyError(err)); } finally { setBusy(false); }
  }
  async function remove(m: TeamMemberRow) {
    setError(null); setNotice(null); setBusy(true);
    try {
      await churchApiRequest(token, "DELETE", `/api/churches/team/${m.id}`);
      setNotice(`${m.name} can no longer sign in to this account.`);
      setConfirmRemove(null);
      await load();
    } catch (err) { setError(friendlyError(err)); } finally { setBusy(false); }
  }

  return (
    <Card className="mt-6" data-testid="card-team">
      <CardHeader>
        <CardTitle className="text-lg">Team</CardTitle>
        <CardDescription>
          Everyone here signs in to this church account with their own email and password. Nobody needs to share a password.
          {isHolder ? " Add your Survey Coordinator or a colleague and they'll get an invite email." : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {!info ? <p className="text-sm text-muted-foreground">{error ?? "Loading…"}</p> : (
          <>
            <ul className="divide-y rounded-lg border" data-testid="list-team">
              <li className="flex items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium truncate">{info.holder.name}</p>
                  <p className="text-xs text-muted-foreground truncate">{info.holder.email}</p>
                </div>
                <span className="text-xs rounded-full bg-primary/10 text-primary px-2 py-0.5 shrink-0">Account holder</span>
              </li>
              {info.members.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center justify-between gap-3 p-3" data-testid={`row-team-${m.email}`}>
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{m.name}{info.viewer.id === m.id ? " (you)" : ""}</p>
                    <p className="text-xs text-muted-foreground truncate">{m.email}</p>
                    <p className="text-xs text-muted-foreground">
                      {m.status === "active" ? `Joined ${shortDate(m.joinedAt)}` : `Invited ${shortDate(m.invitedAt)} · hasn't chosen a password yet`}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className={`text-xs rounded-full px-2 py-0.5 ${m.status === "active" ? "bg-muted" : "bg-amber-100 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"}`}>{m.status !== "active" ? "Invite sent" : m.campusId ? "Campus leader" : "Team member"}{campusName(m.campusId) ? ` · ${campusName(m.campusId)}` : ""}</span>
                    {isHolder && m.status === "invited" && <Button type="button" variant="outline" size="sm" disabled={busy || isDemo} onClick={() => resend(m)} data-testid={`button-resend-${m.email}`}>Resend invite</Button>}
                    {isHolder && (confirmRemove === m.id
                      ? <><Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => remove(m)} data-testid={`button-confirm-remove-${m.email}`}>Remove</Button><Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRemove(null)}>Cancel</Button></>
                      : <Button type="button" variant="ghost" size="sm" disabled={busy || isDemo} onClick={() => setConfirmRemove(m.id)} data-testid={`button-remove-${m.email}`}>Remove</Button>)}
                  </div>
                </li>
              ))}
            </ul>

            {isHolder ? (full && !info.campuses?.length ? (
              <p className="text-sm text-muted-foreground">Your team is full ({info.maxMembers} people plus you). Remove someone to add another person.</p>
            ) : (
              <form onSubmit={add} className="space-y-3 rounded-lg border p-4" data-testid="form-add-team">
                <p className="text-sm font-semibold">Add someone</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="team-name">Name</Label>
                    <Input id="team-name" value={name} onChange={(e) => setName(e.target.value)} required disabled={isDemo} data-testid="input-team-name" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="team-email">Email</Label>
                    <Input id="team-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required disabled={isDemo} data-testid="input-team-email" />
                  </div>
                </div>
                {!!info.campuses?.length && <div className="space-y-1.5">
                  <Label htmlFor="team-campus">What should they see?</Label>
                  <select id="team-campus" className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={campusId} onChange={(e) => setCampusId(e.target.value)} data-testid="select-team-campus">
                    <option value="">The whole church (all campuses and settings)</option>
                    {info.campuses.map((c) => <option key={c.id} value={c.id}>{c.name} only, plus the overall report</option>)}
                  </select>
                  <p className="text-xs text-muted-foreground">Campus leaders don't count toward your {info.maxMembers} team members. Each campus can have two.</p>
                </div>}
                {!campusId && <label className="flex items-start gap-3 text-sm cursor-pointer">
                  <input type="checkbox" className="mt-1 h-4 w-4 accent-[hsl(var(--primary))]" checked={makeCoordinator} onChange={(e) => setMakeCoordinator(e.target.checked)} disabled={isDemo} data-testid="checkbox-team-coordinator" />
                  <span>Also make them the Survey Coordinator (they'll receive the preparation and progress emails)</span>
                </label>}
                <p className="text-xs text-muted-foreground">They'll get an email from Jesus Journey with a link to choose their own password. The link lasts 7 days, and you can resend it.</p>
                <Button type="submit" disabled={busy || isDemo} data-testid="button-add-team">{busy ? "Sending..." : "Send invite"}</Button>
              </form>
            )) : (
              <p className="text-sm text-muted-foreground" data-testid="text-team-member-note">Only {info.holder.name}, the account holder, can add or remove people. Ask them if someone else needs access.</p>
            )}
            {error && <Alert variant="destructive" data-testid="alert-team-error"><AlertDescription>{error}</AlertDescription></Alert>}
            {notice && !error && <Alert data-testid="alert-team-notice"><AlertDescription>{notice}</AlertDescription></Alert>}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function ChurchSettings() {
  const [, setLocation] = useLocation();
  const { token, church, setChurch, viewer } = useChurchAuth();
  const isMember = viewer?.role === "member";
  const refreshChurch = () => { if (token) churchApiRequest(token, "GET", "/api/churches/me").then((r) => r.json()).then((j) => setChurch(j.church)).catch(() => {}); };

  const [name, setName] = useState("");
  const [contactName, setContactName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [region, setRegion] = useState("");
  const [coordName, setCoordName] = useState("");
  const [coordEmail, setCoordEmail] = useState("");
  const [pastorName, setPastorName] = useState("");
  const [pastorEmail, setPastorEmail] = useState("");
  const [pastorResults, setPastorResults] = useState(false);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!token) {
      setLocation("/church");
      return;
    }
  }, [token, setLocation]);

  useEffect(() => {
    if (church) {
      setName(church.name);
      setContactName(church.primaryContactName);
      setEmail(church.primaryContactEmail);
      setPhone(church.primaryContactPhone ?? "");
      setRegion(church.region ?? "");
      setCoordName(church.surveyCoordinatorName ?? "");
      setCoordEmail(church.surveyCoordinatorEmail ?? "");
      setPastorName(church.leadPastorName ?? "");
      setPastorEmail(church.leadPastorEmail ?? "");
      setPastorResults(!!church.leadPastorReceivesResults);
    }
  }, [church]);

  // Campus leaders have no church settings; their password form is on the dashboard.
  useEffect(() => { if (viewer?.campusId) setLocation("/dashboard"); }, [viewer?.campusId, setLocation]);

  if (!token || !church || viewer?.campusId) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    setSaving(true);
    try {
      const res = await churchApiRequest(token, "PATCH", "/api/churches/me", {
        name,
        primaryContactName: contactName,
        primaryContactEmail: email,
        primaryContactPhone: phone,
        region,
        surveyCoordinatorName: coordName,
        surveyCoordinatorEmail: coordEmail,
        leadPastorName: pastorName,
        leadPastorEmail: pastorEmail,
        leadPastorReceivesResults: pastorResults && !!pastorEmail.trim(),
      });
      const json = await res.json();
      setChurch(json.church);
      setSaved(true);
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const cleaned = msg.replace(/^\d+:\s*/, "");
      try {
        const parsed = JSON.parse(cleaned);
        setError(parsed.message ?? cleaned);
      } catch {
        setError(cleaned);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="border-b border-border">
        <div className="max-w-6xl mx-auto px-4 py-4 flex items-center justify-between gap-4">
          <JJBrandLockup logoClassName="h-8 w-12" />
          <Button variant="outline" size="sm" onClick={() => setLocation("/dashboard")} data-testid="button-back-dashboard">
            Back to dashboard
          </Button>
        </div>
      </header>

      <main className="flex-1 max-w-2xl mx-auto px-4 py-10 w-full">
        <div className="mb-6">
          <h1 className="text-xl font-semibold tracking-tight">Account settings</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Update your church name and contact details. This is who we'll reach out to about your surveys and reports.
          </p>
        </div>

        <ChurchMovementNotice token={token} isDemo={!!church?.isDemo} settings />

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Contact information</CardTitle>
            <CardDescription>Your join code is managed separately. You can change your password below.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4" data-testid="form-church-settings">
              <div className="space-y-1.5">
                <Label htmlFor="settings-church-name">Church or group name</Label>
                <Input id="settings-church-name" value={name} onChange={(e) => setName(e.target.value)} required data-testid="input-settings-church-name" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settings-contact-name">Account holder name</Label>
                <Input id="settings-contact-name" value={contactName} onChange={(e) => setContactName(e.target.value)} required disabled={isMember} data-testid="input-settings-contact-name" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settings-email">Account holder email (their sign-in)</Label>
                <Input id="settings-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required disabled={isMember} data-testid="input-settings-email" />
                {isMember && <p className="text-xs text-muted-foreground">Only the account holder can change these. Your own sign-in is the email your invite was sent to.</p>}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settings-phone">Phone (optional)</Label>
                <Input id="settings-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="e.g. (604) 555-0132" data-testid="input-settings-phone" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settings-region">Region (optional)</Label>
                <Input id="settings-region" value={region} onChange={(e) => setRegion(e.target.value)} placeholder="e.g. British Columbia" data-testid="input-settings-region" />
              </div>

              <fieldset className="space-y-4 rounded-lg border p-4" data-testid="fieldset-survey-contacts">
                <legend className="px-1 text-sm font-semibold">Survey contacts</legend>
                <p className="text-xs text-muted-foreground -mt-2">The Survey Coordinator receives preparation, launch, participation and closing emails, with the primary contact copied. Each person receives their own email.</p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="settings-coord-name">Survey Coordinator name</Label>
                    <Input id="settings-coord-name" value={coordName} onChange={(e) => setCoordName(e.target.value)} data-testid="input-settings-coord-name" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="settings-coord-email">Survey Coordinator email</Label>
                    <Input id="settings-coord-email" type="email" value={coordEmail} onChange={(e) => setCoordEmail(e.target.value)} data-testid="input-settings-coord-email" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="settings-pastor-name">Lead pastor name</Label>
                    <Input id="settings-pastor-name" value={pastorName} onChange={(e) => setPastorName(e.target.value)} data-testid="input-settings-pastor-name" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="settings-pastor-email">Lead pastor email</Label>
                    <Input id="settings-pastor-email" type="email" value={pastorEmail} onChange={(e) => setPastorEmail(e.target.value)} data-testid="input-settings-pastor-email" />
                  </div>
                </div>
                <label htmlFor="settings-pastor-results" className="flex items-start gap-3 text-sm cursor-pointer">
                  <input id="settings-pastor-results" type="checkbox" className="mt-1 h-4 w-4 accent-[hsl(var(--primary))]" checked={pastorResults} onChange={(e) => setPastorResults(e.target.checked)} disabled={!pastorEmail.trim()} data-testid="checkbox-pastor-results" />
                  <span>The lead pastor should receive the “results are ready” email</span>
                </label>
              </fieldset>

              {error && (
                <Alert variant="destructive" data-testid="alert-settings-error">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              {saved && !error && (
                <Alert data-testid="alert-settings-saved">
                  <AlertDescription>Your contact information has been updated.</AlertDescription>
                </Alert>
              )}

              <Button type="submit" disabled={saving} data-testid="button-save-settings">
                {saving ? "Saving..." : "Save changes"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <TeamCard token={token} isDemo={!!church.isDemo} hasCoordinator={!!church.surveyCoordinatorEmail} onCoordinatorChanged={refreshChurch} />

        <ChangePasswordCard token={token} isDemo={!!church.isDemo} />
      </main>
    </div>
  );
}
