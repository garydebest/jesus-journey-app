import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { JJLogo } from "@/lib/logo";
import { churchApiRequest } from "@/lib/churchAuth";
import { friendlyError } from "@/lib/friendlyError";

/** Opened from the confirmation email. Opening it changes nothing; the button does. */
export function MovementConfirm({ token }: { token: string }) {
  const [found, setFound] = useState<{ churchName: string; movementName: string } | { expired: true } | null>(null);
  const [done, setDone] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    churchApiRequest(null, "POST", "/api/movement-confirm/check", { token }).then((r) => r.json()).then(setFound).catch((e) => setError(friendlyError(e)));
  }, [token]);
  async function confirm() {
    setBusy(true); setError(null);
    try { await churchApiRequest(null, "POST", "/api/movement-confirm", { token }); setDone(true); } catch (e) { setError(friendlyError(e)); } finally { setBusy(false); }
  }
  const details = found && "churchName" in found ? found : null;
  return (
    <main className="min-h-screen flex items-center justify-center bg-background px-4 py-12">
      <div className="w-full max-w-lg">
        <JJLogo className="h-10 w-16 mx-auto mb-8" />
        <Card>
          <CardHeader><CardTitle className="text-lg" data-testid="text-confirm-title">{done ? "Your church is connected" : details ? `Connect ${details.churchName} with ${details.movementName}?` : found ? "This link no longer works" : "Checking your link..."}</CardTitle></CardHeader>
          <CardContent className="space-y-4 text-sm leading-relaxed text-muted-foreground">
            {done && <p>Combined totals from your next survey will be added to the movement report. You don't need to do anything else.</p>}
            {found && !details && <p>It has expired or has already been used. Please write to admin@jesusjourney.life if you need a new one.</p>}
            {details && !done && <>
              <p>Combined totals from your next survey will be added to one overall movement report.</p>
              <p>Your movement will see that your church took part and how many people responded. It will not see your church's reports. If it provides your facilitator, that person must keep your results confidential, and you may ask for someone from outside the movement.</p>
              <p>Once your survey closes, its totals cannot be removed from that cycle.</p>
              <Button className="w-full" onClick={confirm} disabled={busy} data-testid="button-confirm-movement">{busy ? "Please wait..." : "Confirm connection"}</Button>
              <p>If you do not wish to take part, close this page.</p>
            </>}
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
