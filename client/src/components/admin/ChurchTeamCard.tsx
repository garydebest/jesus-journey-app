import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { adminApiRequest } from "@/lib/adminAuth";
import { friendlyError } from "@/lib/friendlyError";

interface Row { id: string; name: string; email: string; status: "active" | "invited"; invitedAt: string; lastSignInAt: string | null }
interface Team { holder: { name: string; email: string; lastSignInAt: string | null }; members: Row[]; maxMembers: number }

const d = (iso: string | null) => iso ? new Date(iso).toLocaleDateString() : "never";

/** Who can sign in to a church account, for support: add someone on the church's behalf or resend an invite. */
export function ChurchTeamCard({ token, churchId, isDemo }: { token: string; churchId: string; isDemo: boolean }) {
  const [team, setTeam] = useState<Team | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = () => adminApiRequest(token, "GET", `/api/admin/churches/${churchId}/team`).then((r) => r.json()).then(setTeam).catch((e) => setMsg(friendlyError(e)));
  useEffect(() => { void load(); }, [token, churchId]);

  async function run(fn: () => Promise<Response>, ok: string) {
    setBusy(true); setMsg(null);
    try {
      const json = await (await fn()).json().catch(() => ({}));
      setMsg(json.emailStatus && json.emailStatus !== "sent" ? `Saved, but the email status was "${json.emailStatus}".` : ok);
      await load();
      return true;
    } catch (e) { setMsg(friendlyError(e)); return false; } finally { setBusy(false); }
  }

  return (
    <div className="rounded-lg border p-3 space-y-2" data-testid="admin-church-team">
      <div className="flex items-center justify-between">
        <span className="font-medium">Sign-ins</span>
        {!isDemo && team && team.members.length < team.maxMembers && !adding && <Button size="sm" variant="outline" onClick={() => setAdding(true)} data-testid="button-admin-team-add">Add team member</Button>}
      </div>
      {!team ? <p className="text-xs text-muted-foreground">{msg ?? "Loading…"}</p> : (
        <ul className="space-y-1.5 text-sm">
          <li className="flex justify-between gap-2"><span>{team.holder.name} <span className="text-muted-foreground">{team.holder.email}</span></span><span className="text-xs text-muted-foreground shrink-0">Account holder · last {d(team.holder.lastSignInAt)}</span></li>
          {team.members.map((m) => (
            <li key={m.id} className="flex flex-wrap justify-between gap-2" data-testid={`admin-team-row-${m.email}`}>
              <span>{m.name} <span className="text-muted-foreground">{m.email}</span></span>
              <span className="flex items-center gap-2 text-xs text-muted-foreground shrink-0">
                {m.status === "active" ? `Team member · last ${d(m.lastSignInAt)}` : `Invited ${d(m.invitedAt)}, not joined`}
                {m.status === "invited" && <Button size="sm" variant="ghost" className="h-7 px-2" disabled={busy} onClick={() => run(() => adminApiRequest(token, "POST", `/api/admin/churches/${churchId}/team/${m.id}/resend`), `Invite resent to ${m.email}.`)}>Resend</Button>}
                <Button size="sm" variant="ghost" className="h-7 px-2" disabled={busy} onClick={() => { if (window.confirm(`Remove ${m.name}'s sign-in?`)) void run(() => adminApiRequest(token, "DELETE", `/api/admin/churches/${churchId}/team/${m.id}`), `${m.name} removed.`); }}>Remove</Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <form className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]" onSubmit={async (e) => { e.preventDefault(); if (await run(() => adminApiRequest(token, "POST", `/api/admin/churches/${churchId}/team`, { name, email }), `Invite sent to ${email}.`)) { setAdding(false); setName(""); setEmail(""); } }}>
          <Input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} required data-testid="input-admin-team-name" />
          <Input placeholder="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required data-testid="input-admin-team-email" />
          <div className="flex gap-1"><Button size="sm" type="submit" disabled={busy}>Send invite</Button><Button size="sm" type="button" variant="ghost" onClick={() => setAdding(false)}>Cancel</Button></div>
        </form>
      )}
      {msg && team && <p className="text-xs" data-testid="admin-team-msg">{msg}</p>}
    </div>
  );
}
