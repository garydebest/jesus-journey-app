import { useState } from "react";
import { Button } from "@/components/ui/button";
import { adminApiRequest } from "@/lib/adminAuth";
import { friendlyError } from "@/lib/friendlyError";

/**
 * Owner-only "Delete account" for churches that never purchased a survey and
 * have no responses. The server re-checks everything before deleting.
 */
export function DeleteChurchButton({ token, churchId, churchName, onDeleted }: { token: string; churchId: string; churchName: string; onDeleted: () => void }) {
  const [step, setStep] = useState<"idle" | "checking" | "confirm" | "blocked" | "deleting">("idle");
  const [msg, setMsg] = useState<string | null>(null);

  async function check() {
    setStep("checking"); setMsg(null);
    try {
      const r = await (await adminApiRequest(token, "GET", `/api/admin/churches/${churchId}/deletable`)).json();
      if (!r.canDelete) { setStep("blocked"); setMsg("Only an owner can delete church accounts."); return; }
      if (!r.deletable) { setStep("blocked"); setMsg(`This account can't be deleted: it ${r.reasons.join(", ")}.`); return; }
      setStep("confirm");
    } catch (e) { setStep("idle"); setMsg(friendlyError(e)); }
  }

  async function del() {
    setStep("deleting"); setMsg(null);
    try {
      await adminApiRequest(token, "DELETE", `/api/admin/churches/${churchId}`);
      onDeleted();
    } catch (e) { setStep("idle"); setMsg(friendlyError(e)); }
  }

  return (
    <div className="border-t border-border pt-3 space-y-2" data-testid={`admin-delete-church-${churchId}`}>
      {step === "confirm" || step === "deleting" ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 space-y-2">
          <p className="text-sm">
            Permanently delete <strong>{churchName}</strong>? This removes the account, its team sign-ins, its unpaid survey setup and its email history. It can't be undone.
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={step === "deleting"} onClick={del} data-testid={`button-admin-delete-confirm-${churchId}`}>
              {step === "deleting" ? "Deleting…" : "Yes, delete permanently"}
            </Button>
            <Button size="sm" variant="ghost" disabled={step === "deleting"} onClick={() => setStep("idle")}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs text-muted-foreground">No paid survey and no responses. You can delete this account.</span>
          <Button size="sm" variant="outline" className="text-destructive" disabled={step === "checking"} onClick={check} data-testid={`button-admin-delete-${churchId}`}>
            {step === "checking" ? "Checking…" : "Delete account"}
          </Button>
        </div>
      )}
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
    </div>
  );
}
