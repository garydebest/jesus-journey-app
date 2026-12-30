// Admin: campuses of a multi-site survey, with reports, campus debriefs and refunds.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { adminApiRequest, adminApiRequestBlob } from "@/lib/adminAuth";
import type { CampusMeta } from "@/components/dashboard/Campuses";

export type AdminCampus = CampusMeta & { hasSurveyReviewPdf: boolean; hasFacilitatorPdf: boolean; refundDueCents?: number; refundedCents?: number | null };
const FILES = [["report.pdf", "Campus Report", "hasReportPdf"], ["comments-report.pdf", "Comments", "hasCommentsReportPdf"], ["comments-wordcloud.pdf", "Wordcloud", "hasCommentsReportPdf"], ["survey-review.pdf", "Survey Review", "hasSurveyReviewPdf"], ["facilitator.pdf", "Facilitator's Report", "hasFacilitatorPdf"]] as const;

export function CampusesCard({ token, waveId, currency, campuses, facilitatorName, onChanged }: { /** Who else could have led it. Set only for the owner. */ facilitatorName?: string | null; token: string; waveId: string; currency?: string | null; campuses: AdminCampus[]; onChanged: (list: AdminCampus[]) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const money = (cents: number) => `${(cents / 100).toFixed(2)} ${(currency ?? "cad").toUpperCase()}`;
  const update = (id: string, patch: Partial<AdminCampus>) => onChanged(campuses.map((c) => c.id === id ? { ...c, ...patch } : c));
  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key); setMessage(null);
    try { await fn(); } catch (err: any) {
      const raw = String(err?.message ?? err).replace(/^\d+:\s*/, "");
      try { setMessage(JSON.parse(raw).message ?? raw); } catch { setMessage(raw); }
    } finally { setBusy(null); }
  }
  const base = (id: string) => `/api/admin/waves/${waveId}/campuses/${id}`;
  const download = (c: AdminCampus, file: string) => run(`${c.id}:${file}`, async () => {
    const url = URL.createObjectURL(await adminApiRequestBlob(token, `${base(c.id)}/${file}`));
    const a = document.createElement("a");
    a.href = url; a.download = `${c.name.replace(/[^\w-]+/g, "-")}-${file}`; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  });
  const debrief = (c: AdminCampus, body: { bookedAt?: string | null; completed?: boolean; ledByOwner?: boolean }) => run(c.id, async () => {
    await adminApiRequest(token, "PATCH", `${base(c.id)}/debrief`, body);
    update(c.id, { ...(body.bookedAt !== undefined ? { debriefBookedAt: body.bookedAt } : {}), ...(body.completed !== undefined ? { debriefCompletedAt: body.completed ? new Date().toISOString() : null } : {}) });
  });
  const refund = (c: AdminCampus) => run(c.id, async () => {
    const r = await (await adminApiRequest(token, "POST", `${base(c.id)}/refund`, {})).json();
    setConfirm(null); update(c.id, { refundDueCents: 0, refundedCents: r.amountCents, refunded: true });
  });
  return <section className="rounded-lg border p-3 space-y-3" aria-label="Campuses" data-testid="admin-campuses">
    <h3 className="font-semibold">Campuses</h3>
    <ul className="space-y-3 divide-y">{campuses.map((c) => <li key={c.id} className="space-y-2 pt-3 first:pt-0">
      <div className="flex flex-wrap justify-between gap-2"><span className="font-medium">{c.name}</span><span className="font-mono">{c.joinCode ?? "Not paid"}</span></div>
      <p className="text-xs text-muted-foreground">{c.count} responses · {c.adults} adults{c.leaderName ? ` · ${c.leaderName}` : ""}{c.leaderEmail ? ` · ${c.leaderEmail}` : ""}</p>
      {c.reportStatus === "reported" && <div className="flex flex-wrap gap-2">{FILES.filter(([, , has]) => c[has]).map(([file, label]) =>
        <Button key={file} size="sm" variant="outline" disabled={!!busy} onClick={() => download(c, file)}>{busy === `${c.id}:${file}` ? "Preparing…" : label}</Button>)}</div>}
      {c.reportStatus && c.reportStatus !== "reported" && <p className="text-xs">{c.reportStatus === "withheld" ? "No campus report: withheld to protect a smaller campus." : "No campus report: fewer than 30 responses."}</p>}
      {c.debriefPurchased && (!c.reportStatus || c.reportStatus === "reported") && <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs" htmlFor={`campus-debrief-${c.id}`}>Campus debrief</label>
        <Input id={`campus-debrief-${c.id}`} type="date" className="h-8 w-40" value={c.debriefBookedAt ?? ""} disabled={!!busy} onChange={(e) => debrief(c, { bookedAt: e.target.value || null })} />
        {facilitatorName && !c.debriefCompletedAt ? <>
          <Button size="sm" variant="outline" disabled={!!busy || !c.reportStatus} onClick={() => debrief(c, { completed: true })}>Completed by {facilitatorName}</Button>
          <Button size="sm" variant="outline" disabled={!!busy || !c.reportStatus} onClick={() => debrief(c, { completed: true, ledByOwner: true })}>Completed by me</Button>
        </> : <Button size="sm" variant="outline" disabled={!!busy || !c.reportStatus} onClick={() => debrief(c, { completed: !c.debriefCompletedAt })}>{c.debriefCompletedAt ? "Completed · undo" : "Mark completed"}</Button>}</div>}
      {!!c.refundDueCents && <div className="flex flex-wrap items-center gap-2"><span className="text-xs">Refund due: {money(c.refundDueCents)} plus tax</span>
        {confirm === c.id ? <><Button size="sm" variant="destructive" disabled={!!busy} onClick={() => refund(c)}>{busy === c.id ? "Refunding…" : "Confirm refund to card"}</Button><Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button></>
          : <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setConfirm(c.id)} data-testid={`button-campus-refund-${c.name}`}>Refund</Button>}</div>}
      {!!c.refundedCents && <p className="text-xs">Refunded {money(c.refundedCents)}, including tax.</p>}
    </li>)}</ul>
    {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
  </section>;
}
