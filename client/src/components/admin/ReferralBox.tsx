import { useState } from "react";
import { Button } from "@/components/ui/button";
import { adminApiRequest } from "@/lib/adminAuth";
import { friendlyError } from "@/lib/friendlyError";
import { money } from "@/lib/movementText";
import { longDate } from "@shared/movements";
import type { ReferralView } from "@shared/payouts";

function status(r: ReferralView): string {
  const fee = r.cents !== null ? money(r.cents, "cad") : "";
  switch (r.state) {
    case "waiting": return `Recorded ${longDate(r.recordedOn)}. The fee applies if the church buys by ${longDate(r.buyBy)}.`;
    case "late": return `Recorded ${longDate(r.recordedOn)}. The 90 days ended ${longDate(r.buyBy)}. If the church still buys, you decide in Payouts.`;
    case "no_fee": return "No fee is owed: this church's first survey was refunded, or the fee is still being added.";
    case "held": return `${fee} needs your decision in Payouts.`;
    case "owed": return `${fee} owed. It goes on ${r.name}'s next monthly invoice.`;
    case "invoiced": return `${fee} is on ${r.name}'s invoice.`;
    case "paid": return `${fee} paid.`;
    case "removed": return "You decided not to pay this fee.";
  }
}

/** Owner only: tick, choose who introduced the church, save. The server refuses everyone else. */
export function ReferralBox({ token, churchId, churchName, people, referral, onSaved }: { token: string; churchId: string; churchName: string; people: { id: string; name: string }[]; referral: ReferralView | null; onSaved: () => Promise<unknown> }) {
  const [choosing, setChoosing] = useState(false), [person, setPerson] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const locked = referral?.state === "paid";
  const save = async (adminId: string | null) => {
    setBusy(true); setError(null);
    try { await adminApiRequest(token, "PUT", `/api/admin/referrals/${churchId}`, { adminId }); await onSaved(); setChoosing(false); setPerson(""); } catch (e) { setError(friendlyError(e)); } finally { setBusy(false); }
  };
  const toggle = (on: boolean) => { setError(null); if (on) setChoosing(true); else if (!referral) setChoosing(false); else if (window.confirm(`Remove ${referral.name}'s referral of ${churchName}? Any referral fee not yet confirmed on an invoice is removed too.`)) void save(null); };
  return <div className="text-xs space-y-1.5 sm:text-right max-w-xs" data-testid={`referral-${churchId}`}>
    <label className="inline-flex items-center gap-2 text-muted-foreground"><input type="checkbox" className="h-4 w-4 accent-primary" checked={!!referral || choosing} disabled={busy || locked} onChange={(e) => toggle(e.target.checked)} />{referral ? `Referred by ${referral.name}` : "Referred by a facilitator"}</label>
    {choosing && !referral && (people.length ? <div className="space-y-1.5">
      <select aria-label={`Who referred ${churchName}`} className="h-8 w-full rounded-md border border-input bg-background px-2 text-base md:text-sm" value={person} onChange={(e) => setPerson(e.target.value)}><option value="">Choose a facilitator</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
      <p className="text-muted-foreground">Saving emails this person that their referral is recorded.</p>
      <Button size="sm" disabled={!person || busy} onClick={() => save(person)}>{busy ? "Saving..." : "Save referral"}</Button></div> : <p className="text-muted-foreground">Add a facilitator in Settings first.</p>)}
    {referral && <p className="text-muted-foreground">{status(referral)}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}
