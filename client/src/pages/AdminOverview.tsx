import { useState, useEffect, useCallback } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { JJLogo } from "@/lib/logo";
import { WaveReportView } from "@/components/WaveReportView";
import { DebriefingReportView } from "@/components/DebriefingReportView";
import { useAdminAuth, adminApiRequest, adminApiRequestBlob } from "@/lib/adminAuth";
import { ChurchTeamCard } from "@/components/admin/ChurchTeamCard";
import { DeleteChurchButton } from "@/components/admin/DeleteChurchButton";
import type { WaveAggregateSummary } from "@shared/aggregate";
import type { DebriefingReport } from "@shared/debriefing/types";
import { WeeklyCard } from "@/components/admin/WeeklyCard";
import { ReferralBox } from "@/components/admin/ReferralBox";
import type { ReferralView } from "@shared/payouts";
import { ManualSurveyDialog } from "@/components/admin/ManualSurveyDialog";
import { CampusesCard, type AdminCampus } from "@/components/admin/CampusesCard";
import { AdminJourneyPanel, journeyBadge, type AdminJourneyWave } from "@/components/journey/AdminJourneyPanel";
import { ResponseLimitCard, type ResponseLimitWave } from "@/components/journey/ResponseLimitCard";
import { CoreLeadersCard, type CoreLeadersWave } from "@/components/journey/CoreLeadersCard";

interface AdminChurch {
  isDemo?: boolean;
  id: string;
  name: string;
  communityCode: string;
  primaryContactName: string;
  primaryContactEmail: string;
  primaryContactPhone: string | null;
  region: string | null;
  createdAt: string;
  surveyCoordinatorName?: string | null;
  surveyCoordinatorEmail?: string | null;
  growthPlanInterestAt?: string | null;
  lastSignInAt?: string | null;
  unusedWarningSentAt?: string | null;
  assignedAdminId?: string | null;
}

interface AdminWaveEntry {
  wave: {
    id: string;
    label: string;
    joinCode: string | null;
    status: string;
    paymentStatus?: string;
    sizeTier?: string | null;
    priceCents?: number | null;
    currency?: string | null;
    minSampleSize: number;
    opensAt?: string | null;
    closesAt?: string | null;
    closedAt?: string | null;
    createdAt?: string;
    orientationBookedAt?: string | null;
    orientationCompletedAt?: string | null;
    activatedAt?: string | null;
    debriefBookedAt?: string | null;
    debriefCompletedAt?: string | null;
    pricingSource?: string | null;
    paymentMethod?: string | null;
    adminNote?: string | null;
    paymentLinkUrl?: string | null;
    coreLeadersEnabled?: boolean;
    leaderJoinCode?: string | null;
    multiSite?: boolean;
  };
  campuses?: AdminCampus[];
  responseCount: number;
  leaderResponseCount?: number;
  leaderMinimum?: number;
  leaderReview?: { respondentCount: number; generatedAt: string } | null;
  hasReport: boolean;
  hasReportPdf: boolean;
  hasCommentsReportPdf: boolean;
  hasDebriefingReport: boolean;
  hasDebriefingReportPdf: boolean;
  hasSurveyReviewPdf?: boolean;
  hasFacilitatorPdf?: boolean;
}

interface LegacyPathwayFigure {
  num: number;
  name: string;
  goal: string;
  pct: number | null;
}

interface LegacyGoalFigure {
  goal: string;
  pct: number | null;
}

interface LegacySnapshotSummary {
  sourceLabel: string;
  reportDate: string | null;
  surveyWindow: string | null;
  maturityDistribution: { label: string; pct: number }[];
  spiritualChangeDistribution: { label: string; pct: number }[];
  goalAverages: LegacyGoalFigure[];
  pathwayAverages: LegacyPathwayFigure[];
  demographics: Record<string, Record<string, number>>;
  notes: string | null;
}

interface AdminLegacySnapshot {
  id: string;
  respondentCount: number;
  summary: LegacySnapshotSummary;
  sourceFileNote: string | null;
  createdAt: string;
}

interface AdminChurchGroup {
  church: AdminChurch;
  waves: AdminWaveEntry[];
  legacySnapshots: AdminLegacySnapshot[];
  scheduledDeletion?: string | null;
}


// Read-only status labels in the survey rows. Deliberately flat (no border,
// shadow or hover) so they don't look like the real buttons beside them.
function StatusTag({ tone, testId, children }: { tone: "info" | "warn" | "muted"; testId?: string; children: React.ReactNode }) {
  const toneClass = tone === "warn"
    ? "bg-amber-100 text-amber-900 dark:bg-amber-900/30 dark:text-amber-200"
    : tone === "muted" ? "bg-muted text-muted-foreground" : "bg-primary/10 text-primary";
  return <span data-testid={testId} className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${toneClass}`}>{children}</span>;
}

/** The church named in an emailed link, kept while the reader signs in. */
let linkedChurchId: string | null = null;

export function AdminOverview() {
  const [, setLocation] = useLocation();
  const { token, logout } = useAdminAuth();
  const [groups, setGroups] = useState<AdminChurchGroup[]>([]);
  const [accountFilter, setAccountFilter] = useState("customers");
  const [forceClosing, setForceClosing] = useState(false);
  const [forceCloseId, setForceCloseId] = useState<string | null>(null);
  const accountCategory = (g: AdminChurchGroup) => g.church.isDemo ? "demo" : g.waves.some(e => e.wave.paymentStatus === "paid") || g.legacySnapshots.length > 0 ? "customers" : "registered";
  const [facilitators, setFacilitators] = useState<{ id: string; name: string }[]>([]);
  const [myAdminId, setMyAdminId] = useState<string | null>(null);
  const [myRole, setMyRole] = useState<string | null>(null);
  const [savingFacilitatorId, setSavingFacilitatorId] = useState<string | null>(null);
  // "mine" is its own view: every church assigned to me, whatever its category.
  const isOwner = myRole === "owner";
  const visibleGroups = myRole === "admin" ? groups : accountFilter === "mine"
    ? groups.filter(g => !!myAdminId && g.church.assignedAdminId === myAdminId)
    : groups.filter(g => accountFilter === "all" || accountCategory(g) === accountFilter);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reportChurch, setReportChurch] = useState<AdminChurch | null>(null);
  const [reportWaveEntry, setReportWaveEntry] = useState<AdminWaveEntry | null>(null);
  const [reportSummary, setReportSummary] = useState<WaveAggregateSummary | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadingCommentsId, setDownloadingCommentsId] = useState<string | null>(null);
  const [downloadingWordcloudId, setDownloadingWordcloudId] = useState<string | null>(null);
  const [downloadingDebriefingId, setDownloadingDebriefingId] = useState<string | null>(null);
  const [debriefingWaveEntry, setDebriefingWaveEntry] = useState<AdminWaveEntry | null>(null);
  const [debriefingReport, setDebriefingReport] = useState<DebriefingReport | null>(null);
  const [legacyViewChurch, setLegacyViewChurch] = useState<AdminChurch | null>(null);
  const [legacyViewSnapshot, setLegacyViewSnapshot] = useState<AdminLegacySnapshot | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [rowNotice, setRowNotice] = useState<{ waveId: string; text: string } | null>(null);
  const [markPaidEntry, setMarkPaidEntry] = useState<AdminWaveEntry | null>(null);
  const [markPaidMethod, setMarkPaidMethod] = useState<"offline" | "complimentary">("offline");
  const [markingPaid, setMarkingPaid] = useState(false);
  const [detailChurch, setDetailChurch] = useState<AdminChurch | null>(null);
  const [detailWaveEntry, setDetailWaveEntry] = useState<AdminWaveEntry | null>(null);

  useEffect(() => {
    if (!token) {
      setLocation("/admin/login");
    }
  }, [token, setLocation]);

  const loadChurches = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const res = await adminApiRequest(token, "GET", "/api/admin/churches");
      const json = await res.json();
      setGroups(json.churches);
    } catch (err: any) {
      setError(String(err?.message ?? "Unable to load churches."));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (token) loadChurches();
  }, [token, loadChurches]);

  useEffect(() => {
    if (!token) return;
    adminApiRequest(token, "GET", "/api/admin/me").then(r => r.json()).then(j => {
      setMyAdminId(j?.id ?? null); setMyRole(j?.role ?? null);
      if (j?.role === "owner") adminApiRequest(token, "GET", "/api/admin/facilitators").then(r => r.json()).then(f => setFacilitators(f.facilitators ?? [])).catch(() => {});
    }).catch(() => {});
  }, [token]);

  const [referrals, setReferrals] = useState<{ people: { id: string; name: string }[]; referrals: ReferralView[] } | null>(null);
  const loadReferrals = useCallback(() => adminApiRequest(token, "GET", "/api/admin/referrals").then(r => r.json()).then(setReferrals), [token]);
  useEffect(() => { if (token && isOwner) loadReferrals().catch(() => setError("Referrals could not be loaded.")); }, [token, isOwner, loadReferrals]);

  // The weekly list links to a church: show it whatever its category, then scroll to its card.
  const [openChurchId, setOpenChurchId] = useState(() => (linkedChurchId = new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("church") ?? linkedChurchId));
  useEffect(() => {
    if (!openChurchId || loading || !myRole) return;
    if (isOwner && accountFilter !== "all") { setAccountFilter("all"); return; }
    const card = document.getElementById(`church-${openChurchId}`);
    card?.scrollIntoView({ block: "start" }); card?.focus({ preventScroll: true });
    linkedChurchId = null; setOpenChurchId(null);
  }, [openChurchId, loading, myRole, isOwner, accountFilter]);

  async function handleAssignFacilitator(churchId: string, adminId: string) {
    if (!token) return;
    setSavingFacilitatorId(churchId);
    setError(null);
    try {
      await adminApiRequest(token, "PATCH", `/api/admin/churches/${churchId}/facilitator`, { adminId: adminId || null });
      setGroups(gs => gs.map(g => g.church.id === churchId ? { ...g, church: { ...g.church, assignedAdminId: adminId || null } } : g));
    } catch (err: any) {
      setError(String(err?.message ?? "Couldn't save the facilitator."));
    } finally {
      setSavingFacilitatorId(null);
    }
  }

  async function handleForceClose(waveId: string) {
    setForceClosing(true);
    try {
      await adminApiRequest(token, "POST", `/api/admin/waves/${waveId}/close`);
      setForceCloseId(null);
      await loadChurches();
    } catch (err: any) {
      setError(String(err?.message ?? err));
    } finally {
      setForceClosing(false);
    }
  }

  async function handleViewReport(church: AdminChurch, entry: AdminWaveEntry) {
    setReportChurch(church);
    setReportWaveEntry(entry);
    setReportSummary(null);
    try {
      const res = await adminApiRequest(token, "GET", `/api/admin/waves/${entry.wave.id}/report`);
      const json = await res.json();
      setReportSummary(json.snapshot.summary);
    } catch {
      // dialog shows fallback text
    }
  }

  async function handleDownloadFullReport(entry: AdminWaveEntry) {
    setDownloadingId(entry.wave.id);
    try {
      const blob = await adminApiRequestBlob(token, `/api/admin/waves/${entry.wave.id}/report.pdf`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "Our-Journey-with-Jesus-Report.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(String(err?.message ?? "Full PDF report is not available."));
    } finally {
      setDownloadingId(null);
    }
  }

  async function handleViewDebriefing(entry: AdminWaveEntry) {
    setDebriefingWaveEntry(entry);
    setDebriefingReport(null);
    try {
      const res = await adminApiRequest(token, "GET", `/api/admin/waves/${entry.wave.id}/debriefing`);
      const json = await res.json();
      setDebriefingReport(json.debriefing.report);
    } catch {
      // dialog shows fallback text
    }
  }

  async function handleDownloadDebriefingPdf(entry: AdminWaveEntry) {
    setDownloadingDebriefingId(entry.wave.id);
    try {
      const blob = await adminApiRequestBlob(token, `/api/admin/waves/${entry.wave.id}/debriefing.pdf`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "Debriefing-Report.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(String(err?.message ?? "Debriefing report PDF is not available."));
    } finally {
      setDownloadingDebriefingId(null);
    }
  }

  async function handleDownloadSavedPdf(entry: AdminWaveEntry, route: "survey-review.pdf" | "facilitator.pdf", filename: string) {
    setDownloadingDebriefingId(`${entry.wave.id}:${route}`);
    try {
      const blob = await adminApiRequestBlob(token, `/api/admin/waves/${entry.wave.id}/${route}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(String(err?.message ?? "This report is not available."));
    } finally {
      setDownloadingDebriefingId(null);
    }
  }

  async function handleDownloadCommentsReport(entry: AdminWaveEntry) {
    setDownloadingCommentsId(entry.wave.id);
    try {
      const blob = await adminApiRequestBlob(token, `/api/admin/waves/${entry.wave.id}/comments-report.pdf`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "Comments-Report.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(String(err?.message ?? "Comments report is not available."));
    } finally {
      setDownloadingCommentsId(null);
    }
  }

  async function handleDownloadCommentsWordcloud(entry: AdminWaveEntry) {
    setDownloadingWordcloudId(entry.wave.id);
    try {
      const blob = await adminApiRequestBlob(token, `/api/admin/waves/${entry.wave.id}/comments-wordcloud.pdf`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "Comments-Wordcloud.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(String(err?.message ?? "Comments wordcloud is not available."));
    } finally {
      setDownloadingWordcloudId(null);
    }
  }

  async function handleCopyPaymentLink(entry: AdminWaveEntry) {
    try {
      const json = await (await adminApiRequest(token, "POST", `/api/admin/waves/${entry.wave.id}/payment-link`)).json();
      try { await navigator.clipboard.writeText(json.paymentLinkUrl); setRowNotice({ waveId: entry.wave.id, text: `Payment link copied: ${json.paymentLinkUrl}` }); }
      catch { setRowNotice({ waveId: entry.wave.id, text: `Payment link: ${json.paymentLinkUrl}` }); }
    } catch (err: any) {
      setRowNotice({ waveId: entry.wave.id, text: String(err?.message ?? err) });
    }
  }

  async function handleMarkPaid() {
    if (!markPaidEntry) return;
    setMarkingPaid(true);
    try {
      await adminApiRequest(token, "POST", `/api/admin/waves/${markPaidEntry.wave.id}/mark-paid`, { method: markPaidMethod });
      setMarkPaidEntry(null);
      await loadChurches();
    } catch (err: any) {
      setError(String(err?.message ?? err));
      setMarkPaidEntry(null);
    } finally {
      setMarkingPaid(false);
    }
  }

  const formatWavePrice = (cents: number, currency?: string | null) =>
    `${(currency ?? "usd").toUpperCase()} ${cents % 100 === 0 ? (cents / 100).toFixed(0) : (cents / 100).toFixed(2)}`;

  function handleSignOut() {
    logout();
    setLocation("/admin/login");
  }

  if (!token) {
    return null;
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border print:hidden">
        <div className="max-w-5xl mx-auto px-4 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <JJLogo className="h-8 w-12" />
            <div>
              <div className="text-sm font-semibold">{isOwner ? "Administrator overview" : "Facilitator overview"}</div>
              <div className="text-xs text-muted-foreground">{isOwner ? "All churches, contacts, and surveys" : "Churches assigned to you"}</div>
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {isOwner && <Button variant="outline" size="sm" onClick={() => setLocation("/admin/movements")} data-testid="button-admin-movements">
              Movements
            </Button>}
            {isOwner && <Button variant="outline" size="sm" onClick={() => setLocation("/admin/payouts")} data-testid="button-admin-payouts">
              Payouts
            </Button>}
            <Button variant="outline" size="sm" onClick={() => setLocation("/admin/account")} data-testid="button-admin-account">
              My account
            </Button>
            <Button variant="outline" size="sm" onClick={handleSignOut} data-testid="button-admin-signout">
              Sign out
            </Button>
          </div>
        </div>
      </header>
      <main className="max-w-5xl mx-auto px-4 py-8 space-y-6 print:p-0">
        {token && myRole && <WeeklyCard token={token} onOpenChurch={setOpenChurchId} />}
        <div className="space-y-6 print:hidden">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-xl font-semibold">{isOwner ? "Church accounts" : "My churches"}</h1>
            {isOwner && <Button size="sm" onClick={() => setManualOpen(true)} data-testid="button-add-manual-survey">Add church survey</Button>}
          </div>
          {isOwner && <>
          <p className="text-sm text-muted-foreground">These are account registrations, not sign-in records. Registering does not purchase a survey or activate a participant code.</p>
          <div className="flex flex-wrap gap-2">
            {[["customers", "Customers & historical records"], ["registered", "Registered, no purchase"], ["demo", "Demo"], ["all", "All accounts"]].map(([value, label]) => <Button key={value} size="sm" variant={accountFilter === value ? "default" : "outline"} aria-pressed={accountFilter === value} onClick={() => setAccountFilter(value)}>{label} ({groups.filter(g => value === "all" || accountCategory(g) === value).length})</Button>)}
            {myAdminId && (
              <Button size="sm" variant={accountFilter === "mine" ? "default" : "outline"} aria-pressed={accountFilter === "mine"} onClick={() => setAccountFilter("mine")} data-testid="button-filter-my-churches">
                My churches ({groups.filter(g => g.church.assignedAdminId === myAdminId).length})
              </Button>
            )}
          </div>
          </>}
        </div>
        {error && (
          <Alert variant="destructive" data-testid="alert-admin-error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading churches...</p>
        ) : visibleGroups.length === 0 ? (
          <p className="text-sm text-muted-foreground">{myRole === "admin" ? "No churches are assigned to you yet. Gary assigns each church to its facilitator." : accountFilter === "mine" ? "No churches are assigned to you yet. Choose your name in a church's Facilitator dropdown." : "No accounts in this category."}</p>
        ) : (
          visibleGroups.map(({ church, waves, legacySnapshots, scheduledDeletion }) => (
            <Card key={church.id} id={`church-${church.id}`} tabIndex={-1} className="scroll-mt-4 focus:outline-none focus:ring-2 focus:ring-ring" data-testid={`card-admin-church-${church.id}`}>
              <CardContent className="pt-6 space-y-4">
                <div className="flex flex-wrap sm:flex-nowrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">{church.name}</div>
                    <div className="text-xs text-muted-foreground mt-0.5 break-all">
                      {church.primaryContactName} · {church.primaryContactEmail}
                      {church.primaryContactPhone ? ` · ${church.primaryContactPhone}` : ""}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {church.isDemo ? "Shared demo account" : waves.some(e => e.wave.paymentStatus === "paid") ? "Survey customer" : legacySnapshots.length ? "Historical report account" : "Registered, no purchase"}
                      {church.region ? ` · ${church.region}` : ""}
                    </div>
                    {scheduledDeletion && (
                      <div className="text-xs text-muted-foreground" data-testid={`text-scheduled-deletion-${church.id}`}>
                        Registered {new Date(church.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}
                        {church.lastSignInAt ? ` · last signed in ${new Date(church.lastSignInAt).toLocaleDateString(undefined, { dateStyle: "medium" })}` : " · not signed in since registering"}
                        {` · deleted automatically ${new Date(scheduledDeletion + "T12:00:00Z").toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" })} unless they sign in or buy a survey`}
                        {church.unusedWarningSentAt ? " (notice sent)" : ""}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-col items-start sm:items-end gap-2 shrink-0">
                  {isOwner && <Badge variant="secondary">{church.isDemo ? `${waves.length} demo survey` : `${waves.filter(e => e.wave.paymentStatus === "paid").length} purchased${waves.some(e => e.wave.paymentStatus !== "paid") ? ` · ${waves.filter(e => e.wave.paymentStatus !== "paid").length} unpaid` : ""}`}</Badge>}
                  {isOwner && !church.isDemo && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      Facilitator
                      <select
                        aria-label={`Facilitator for ${church.name}`}
                        className="h-8 rounded-md border border-input bg-background px-2 text-base md:text-sm text-foreground"
                        value={church.assignedAdminId ?? ""}
                        disabled={savingFacilitatorId === church.id}
                        onChange={(e) => handleAssignFacilitator(church.id, e.target.value)}
                        data-testid={`select-facilitator-${church.id}`}
                      >
                        <option value="">Not assigned</option>
                        {facilitators.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                        {church.assignedAdminId && !facilitators.some(f => f.id === church.assignedAdminId) && <option value={church.assignedAdminId}>Removed administrator</option>}
                      </select>
                    </label>
                  )}
                  {isOwner && token && referrals && !church.isDemo && !church.primaryContactEmail.startsWith("legacy+") && (
                    <ReferralBox token={token} churchId={church.id} churchName={church.name} people={referrals.people} onSaved={loadReferrals}
                      referral={referrals.referrals.find(r => r.churchId === church.id) ?? null} />
                  )}
                  </div>
                </div>

                {legacySnapshots.length > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <div className="text-xs font-medium text-muted-foreground">Historical records (pre-app, from PDF reports)</div>
                    {legacySnapshots.map((snap) => (
                      <div
                        key={snap.id}
                        className="flex items-center justify-between gap-4 flex-wrap"
                        data-testid={`row-admin-legacy-${snap.id}`}
                      >
                        <div>
                          <div className="text-sm">{snap.summary.sourceLabel}</div>
                          <div className="text-xs text-muted-foreground">
                            {snap.summary.reportDate ? `Report date ${snap.summary.reportDate}` : "Report date unknown"} · {snap.respondentCount} respondents
                            {snap.summary.surveyWindow ? ` · window ${snap.summary.surveyWindow}` : ""}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge variant="secondary">legacy</Badge>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setLegacyViewChurch(church);
                              setLegacyViewSnapshot(snap);
                            }}
                            data-testid={`button-admin-view-legacy-${snap.id}`}
                          >
                            View summary
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {waves.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No survey purchases. No active participant code.</p>
                ) : (
                  <div className="space-y-2 border-t border-border pt-3">
                    {waves.map((entry) => (
                      <div
                        key={entry.wave.id}
                        className="flex items-center justify-between gap-4 flex-wrap"
                        data-testid={`row-admin-wave-${entry.wave.id}`}
                      >
                        <div>
                          <button
                            type="button"
                            className="text-sm font-medium text-left hover:underline"
                            onClick={() => {
                              setDetailChurch(church);
                              setDetailWaveEntry(entry);
                            }}
                            data-testid={`button-admin-wave-detail-${entry.wave.id}`}
                          >
                            {entry.wave.label}
                          </button>
                          <div className="text-xs text-muted-foreground">
                            {entry.wave.joinCode ? `${entry.wave.status === "not_started" ? "Reserved code" : entry.wave.status === "closed" ? "Closed code" : "Survey code"} ${entry.wave.joinCode}` : entry.campuses ? `${entry.campuses.length} campuses` : "No activated code"} · {entry.responseCount} responses · needs {Math.ceil(entry.wave.minSampleSize * 0.5)} to close (50% of {entry.wave.minSampleSize} total adults)
                          </div>
                          {entry.wave.adminNote && <div className="text-xs text-muted-foreground">Note: {entry.wave.adminNote}</div>}
                          {rowNotice?.waveId === entry.wave.id && <div role="status" className="text-xs break-all text-primary" data-testid={`text-row-notice-${entry.wave.id}`}>{rowNotice.text}</div>}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <StatusTag tone={entry.wave.status === "closed" ? "muted" : "info"}>{entry.wave.status === "not_started" && entry.wave.paymentStatus === "paid" ? journeyBadge(entry.wave) : entry.wave.status.replaceAll("_", " ")}</StatusTag>
                          {entry.wave.status === "closed" && journeyBadge(entry.wave) && <StatusTag tone="muted" testId={`badge-debrief-${entry.wave.id}`}>{journeyBadge(entry.wave)}</StatusTag>}
                          {entry.wave.paymentStatus === "paid" && (
                            <Button size="sm" variant="outline" onClick={() => { setDetailChurch(church); setDetailWaveEntry(entry); }} data-testid={`button-admin-journey-${entry.wave.id}`}>Journey</Button>
                          )}
                          {isOwner && entry.wave.paymentStatus && (
                            <StatusTag tone={entry.wave.paymentStatus === "paid" ? "muted" : "warn"} testId={`badge-payment-${entry.wave.id}`}>
                              {entry.wave.paymentStatus}
                              {typeof entry.wave.priceCents === "number"
                                ? ` · ${formatWavePrice(entry.wave.priceCents, entry.wave.currency)}`
                                : ""}
                            </StatusTag>
                          )}
                          {entry.wave.pricingSource === "admin_custom" && (
                            <StatusTag tone="muted" testId={`badge-custom-${entry.wave.id}`}>
                              {entry.wave.paymentMethod === "offline" ? "custom · paid outside Stripe" : entry.wave.paymentMethod === "complimentary" ? "complimentary" : "custom price"}
                            </StatusTag>
                          )}
                          {entry.wave.pricingSource === "admin_custom" && entry.wave.paymentStatus === "unpaid" && (
                            <>
                              {entry.wave.paymentMethod === "stripe" && (
                                <Button size="sm" variant="outline" onClick={() => handleCopyPaymentLink(entry)} data-testid={`button-copy-pay-link-${entry.wave.id}`}>Copy payment link</Button>
                              )}
                              <Button size="sm" variant="outline" onClick={() => { setMarkPaidMethod("offline"); setMarkPaidEntry(entry); }} data-testid={`button-mark-paid-${entry.wave.id}`}>Mark paid</Button>
                            </>
                          )}
                          {entry.hasReport ? (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => handleViewReport(church, entry)}
                                data-testid={`button-admin-view-${entry.wave.id}`}
                              >
                                View summary
                              </Button>
                              {entry.hasReportPdf && (
                                <Button
                                  size="sm"
                                  onClick={() => handleDownloadFullReport(entry)}
                                  disabled={downloadingId === entry.wave.id}
                                  data-testid={`button-admin-download-${entry.wave.id}`}
                                >
                                  {downloadingId === entry.wave.id ? "Preparing..." : "Download PDF"}
                                </Button>
                              )}
                              {entry.hasCommentsReportPdf && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleDownloadCommentsReport(entry)}
                                  disabled={downloadingCommentsId === entry.wave.id}
                                  data-testid={`button-admin-download-comments-${entry.wave.id}`}
                                >
                                  {downloadingCommentsId === entry.wave.id ? "Preparing..." : "Comments PDF"}
                                </Button>
                              )}
                              {entry.hasCommentsReportPdf && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleDownloadCommentsWordcloud(entry)}
                                  disabled={downloadingWordcloudId === entry.wave.id}
                                  data-testid={`button-admin-download-wordcloud-${entry.wave.id}`}
                                >
                                  {downloadingWordcloudId === entry.wave.id ? "Preparing..." : "Wordcloud PDF"}
                                </Button>
                              )}
                              {entry.hasFacilitatorPdf && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleDownloadSavedPdf(entry, "facilitator.pdf", "Facilitators-Report.pdf")}
                                  disabled={downloadingDebriefingId === `${entry.wave.id}:facilitator.pdf`}
                                  data-testid={`button-admin-download-facilitator-${entry.wave.id}`}
                                >
                                  {downloadingDebriefingId === `${entry.wave.id}:facilitator.pdf` ? "Preparing..." : "Facilitator's Report"}
                                </Button>
                              )}
                              {entry.hasSurveyReviewPdf && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleDownloadSavedPdf(entry, "survey-review.pdf", "Survey-Review.pdf")}
                                  disabled={downloadingDebriefingId === `${entry.wave.id}:survey-review.pdf`}
                                  data-testid={`button-admin-download-survey-review-${entry.wave.id}`}
                                >
                                  {downloadingDebriefingId === `${entry.wave.id}:survey-review.pdf` ? "Preparing..." : "Survey Review"}
                                </Button>
                              )}
                              {entry.hasDebriefingReport && !entry.hasFacilitatorPdf && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleViewDebriefing(entry)}
                                  data-testid={`button-admin-debriefing-${entry.wave.id}`}
                                >
                                  Debriefing report
                                </Button>
                              )}
                              {entry.hasDebriefingReportPdf && !entry.hasFacilitatorPdf && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleDownloadDebriefingPdf(entry)}
                                  disabled={downloadingDebriefingId === entry.wave.id}
                                  data-testid={`button-admin-download-debriefing-${entry.wave.id}`}
                                >
                                  {downloadingDebriefingId === entry.wave.id ? "Preparing..." : "Debriefing PDF"}
                                </Button>
                              )}
                            </>
                          ) : isOwner && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={church.isDemo || entry.wave.paymentStatus !== "paid" || entry.wave.status === "closed" || entry.responseCount === 0}
                              onClick={() => setForceCloseId(entry.wave.id)}
                              data-testid={`button-admin-close-${entry.wave.id}`}
                            >
                              Force close
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {token && myRole === "owner" && !church.isDemo && !church.primaryContactEmail.startsWith("legacy+") && legacySnapshots.length === 0
                  && waves.every((e) => e.wave.paymentStatus === "unpaid" && !(e.wave as any).paidAt && !(e.wave as any).pricingSource && !(e.wave as any).paymentMethod && e.responseCount === 0) && (
                  <DeleteChurchButton token={token} churchId={church.id} churchName={church.name}
                    onDeleted={() => setGroups((gs) => gs.filter((g) => g.church.id !== church.id))} />
                )}
              </CardContent>
            </Card>
          ))
        )}
        </div>
      </main>

      {token && isOwner && <ManualSurveyDialog open={manualOpen} onOpenChange={setManualOpen} token={token}
        churches={groups.filter((g) => !g.church.isDemo && !g.church.primaryContactEmail.startsWith("legacy+")).map((g) => ({ id: g.church.id, name: g.church.name, email: g.church.primaryContactEmail }))}
        onCreated={loadChurches} />}

      <Dialog open={!!markPaidEntry} onOpenChange={(open) => !open && !markingPaid && setMarkPaidEntry(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Mark this survey paid?</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <p>Use this when {markPaidEntry?.wave.label} was paid outside Stripe, or you've decided not to charge. The church moves to the orientation step and receives the standard purchase confirmation.</p>
            <select aria-label="How it was paid" className="h-9 w-full rounded-md border bg-background px-2 text-base md:text-sm" value={markPaidMethod} onChange={(e) => setMarkPaidMethod(e.target.value as "offline" | "complimentary")}>
              <option value="offline">Paid outside Stripe (e-transfer, cheque)</option>
              <option value="complimentary">Complimentary (no charge)</option>
            </select>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setMarkPaidEntry(null)} disabled={markingPaid}>Cancel</Button>
              <Button onClick={handleMarkPaid} disabled={markingPaid} data-testid="button-confirm-mark-paid">{markingPaid ? "Saving…" : "Mark paid"}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!forceCloseId} onOpenChange={(open) => !open && !forceClosing && setForceCloseId(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Force close this survey?</DialogTitle></DialogHeader>
          <p className="text-sm">This admin override bypasses the 50% target, generates reports and permanently removes raw responses. The survey cannot be reopened.</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={forceClosing} onClick={() => setForceCloseId(null)}>Cancel</Button>
            <Button variant="destructive" disabled={forceClosing} onClick={() => forceCloseId && handleForceClose(forceCloseId)}>{forceClosing ? "Closing…" : "Confirm force close"}</Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!reportWaveEntry} onOpenChange={(open) => !open && setReportWaveEntry(null)}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{reportChurch?.name} — {reportWaveEntry?.wave.label}</DialogTitle>
          </DialogHeader>
          {reportSummary && reportChurch ? (
            <WaveReportView summary={reportSummary} churchName={reportChurch.name} />
          ) : (
            <p className="text-sm text-muted-foreground py-6">Loading report...</p>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!debriefingWaveEntry} onOpenChange={(open) => !open && setDebriefingWaveEntry(null)}>
        <DialogContent className="w-[calc(100%_-_2rem)] max-w-5xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Debriefing report — {debriefingWaveEntry?.wave.label}</DialogTitle>
          </DialogHeader>
          {debriefingReport ? (
            <DebriefingReportView report={debriefingReport} />
          ) : (
            <p className="text-sm text-muted-foreground py-6">Loading debriefing report...</p>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!detailWaveEntry}
        onOpenChange={(open) => {
          if (!open) {
            setDetailChurch(null);
            setDetailWaveEntry(null);
          }
        }}
      >
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{detailChurch?.name} — {detailWaveEntry?.wave.label}</DialogTitle>
          </DialogHeader>
          {detailWaveEntry && (
            <div className="space-y-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Status</span>
                <Badge variant={detailWaveEntry.wave.status === "closed" ? "secondary" : "default"}>
                  {detailWaveEntry.wave.status}
                </Badge>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Join code</span>
                <span className="font-mono">{detailWaveEntry.wave.joinCode ?? (detailWaveEntry.campuses ? "One per campus" : "Not activated")}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Start date</span>
                <span>
                  {detailWaveEntry.wave.opensAt
                    ? new Date(detailWaveEntry.wave.opensAt.slice(0, 10) + "T12:00:00").toLocaleDateString()
                    : detailWaveEntry.wave.createdAt
                      ? new Date(detailWaveEntry.wave.createdAt).toLocaleDateString()
                      : "—"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Progress</span>
                <span>
                  {detailWaveEntry.responseCount} / {detailWaveEntry.wave.minSampleSize} responses
                  {" "}(needs {Math.ceil(detailWaveEntry.wave.minSampleSize * 0.5)} to close)
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">
                  {detailWaveEntry.wave.status === "closed" ? "Closed on" : "Expected close"}
                </span>
                <span>
                  {detailWaveEntry.wave.status === "closed"
                    ? (detailWaveEntry.wave.closedAt ? new Date(detailWaveEntry.wave.closedAt).toLocaleDateString() : "—")
                    : (detailWaveEntry.wave.closesAt ? new Date(detailWaveEntry.wave.closesAt.slice(0, 10) + "T12:00:00").toLocaleDateString() : "Not set")}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Survey Coordinator</span>
                <span className="text-right">{detailChurch?.surveyCoordinatorEmail ? `${detailChurch.surveyCoordinatorName ?? ""} ${detailChurch.surveyCoordinatorEmail}` : "Not named"}</span>
              </div>
              {detailChurch?.growthPlanInterestAt && <p className="text-xs">Growth Plan interest registered {new Date(detailChurch.growthPlanInterestAt).toLocaleDateString()}.</p>}
              {token && isOwner && detailChurch && <ChurchTeamCard key={`team-${detailChurch.id}`} token={token} churchId={detailChurch.id} isDemo={!!detailChurch.isDemo} />}
              {token && detailChurch && myRole === "owner" && (
                <ResponseLimitCard key={`limit-${detailWaveEntry.wave.id}`} token={token} isDemo={!!detailChurch.isDemo}
                  wave={detailWaveEntry.wave as ResponseLimitWave} responseCount={detailWaveEntry.responseCount}
                  onChanged={(w) => {
                    const merged = { ...detailWaveEntry, wave: { ...detailWaveEntry.wave, ...w } };
                    setDetailWaveEntry(merged);
                    setGroups((gs) => gs.map((g) => ({ ...g, waves: g.waves.map((e) => e.wave.id === w.id ? merged : e) })));
                  }} />
              )}
              {token && detailWaveEntry.campuses && (
                <CampusesCard key={`campuses-${detailWaveEntry.wave.id}`} token={token} waveId={detailWaveEntry.wave.id} currency={detailWaveEntry.wave.currency} campuses={detailWaveEntry.campuses}
                  facilitatorName={myRole === "owner" ? facilitators.find((f) => f.id === detailChurch?.assignedAdminId && f.id !== myAdminId)?.name : null}
                  onChanged={(campuses) => {
                    const merged = { ...detailWaveEntry, campuses };
                    setDetailWaveEntry(merged);
                    setGroups((gs) => gs.map((g) => ({ ...g, waves: g.waves.map((e) => e.wave.id === merged.wave.id ? merged : e) })));
                  }} />
              )}
              {token && detailChurch && !detailWaveEntry.wave.multiSite && (
                <CoreLeadersCard key={`leaders-${detailWaveEntry.wave.id}`} token={token} isDemo={!!detailChurch.isDemo} isOwner={myRole === "owner"}
                  wave={detailWaveEntry.wave as CoreLeadersWave} status={detailWaveEntry}
                  onChanged={(w, st) => {
                    const merged = {
                      ...detailWaveEntry,
                      wave: w ? { ...detailWaveEntry.wave, ...w } : detailWaveEntry.wave,
                      ...(st.leaderResponseCount !== undefined ? { leaderResponseCount: st.leaderResponseCount } : {}),
                      ...(st.leaderMinimum !== undefined ? { leaderMinimum: st.leaderMinimum } : {}),
                      ...(st.leaderReview !== undefined ? { leaderReview: st.leaderReview } : {}),
                    };
                    setDetailWaveEntry(merged);
                    setGroups((gs) => gs.map((g) => ({ ...g, waves: g.waves.map((e) => e.wave.id === merged.wave.id ? merged : e) })));
                  }} />
              )}
              {token && detailChurch && (
                <AdminJourneyPanel key={detailWaveEntry.wave.id} token={token} churchName={detailChurch.name} isDemo={!!detailChurch.isDemo}
                  wave={detailWaveEntry.wave as AdminJourneyWave}
                  onChanged={(w) => {
                    const merged = { ...detailWaveEntry, wave: { ...detailWaveEntry.wave, ...w } };
                    setDetailWaveEntry(merged);
                    setGroups((gs) => gs.map((g) => ({ ...g, waves: g.waves.map((e) => e.wave.id === w.id ? merged : e) })));
                  }} />
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!legacyViewSnapshot} onOpenChange={(open) => !open && setLegacyViewSnapshot(null)}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{legacyViewChurch?.name} — {legacyViewSnapshot?.summary.sourceLabel}</DialogTitle>
          </DialogHeader>
          {legacyViewSnapshot ? <LegacySnapshotView snapshot={legacyViewSnapshot} /> : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function LegacySnapshotView({ snapshot }: { snapshot: AdminLegacySnapshot }) {
  const { summary, respondentCount } = snapshot;
  return (
    <div className="space-y-5 text-sm">
      <div className="text-xs text-muted-foreground space-y-0.5">
        <div>Respondents: {respondentCount}</div>
        {summary.reportDate && <div>Report date: {summary.reportDate}</div>}
        {summary.surveyWindow && <div>Survey window: {summary.surveyWindow}</div>}
        {snapshot.sourceFileNote && <div>Source: {snapshot.sourceFileNote}</div>}
      </div>

      {summary.notes && (
        <Alert data-testid="alert-legacy-notes">
          <AlertDescription>{summary.notes}</AlertDescription>
        </Alert>
      )}

      <div>
        <div className="font-medium mb-2">Spiritual maturity profile</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {summary.maturityDistribution.map((m) => (
            <div key={m.label} className="rounded border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{m.label}</div>
              <div className="text-base font-semibold">{m.pct}%</div>
            </div>
          ))}
        </div>
      </div>

      <div>
        <div className="font-medium mb-2">Spiritual change since last year</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {summary.spiritualChangeDistribution.map((c) => (
            <div key={c.label} className="rounded border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{c.label}</div>
              <div className="text-base font-semibold">{c.pct}%</div>
            </div>
          ))}
        </div>
      </div>

      <div>
        <div className="font-medium mb-2">Goal averages</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {summary.goalAverages.map((g) => (
            <div key={g.goal} className="rounded border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{g.goal}</div>
              <div className="text-base font-semibold">{g.pct === null ? "—" : `${g.pct}%`}</div>
              {g.pct === null && <div className="text-[11px] text-muted-foreground">not available in source report</div>}
            </div>
          ))}
        </div>
      </div>

      <div>
        <div className="font-medium mb-2">Pathway averages</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {summary.pathwayAverages.map((p) => (
            <div key={p.num} className="rounded border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{p.num}. {p.name}</div>
              <div className="text-base font-semibold">{p.pct === null ? "—" : `${p.pct}%`}</div>
              {p.pct === null && <div className="text-[11px] text-muted-foreground">not available in source report</div>}
            </div>
          ))}
        </div>
      </div>

      <div>
        <div className="font-medium mb-2">Demographics</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {Object.entries(summary.demographics).map(([category, values]) => (
            <div key={category} className="rounded border border-border px-3 py-2">
              <div className="text-xs font-medium text-muted-foreground mb-1">{category}</div>
              <div className="space-y-0.5">
                {Object.entries(values).map(([label, pct]) => (
                  <div key={label} className="flex justify-between text-xs">
                    <span>{label}</span>
                    <span>{pct}%</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
