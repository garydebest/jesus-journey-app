import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { JJLogo } from "@/lib/logo";
import { churchApiRequest, useChurchAuth } from "@/lib/churchAuth";
import { friendlyError } from "@/lib/friendlyError";

interface InviteInfo { churchName: string; name: string; email: string; holderName: string }

/** Landing page for a church team invite: choose a password and go straight to the dashboard. */
export function JoinTeam({ token: inviteToken }: { token: string }) {
  const [, setLocation] = useLocation();
  const { token, acceptInvite } = useChurchAuth();
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    churchApiRequest(null, "GET", `/api/churches/team/invite/${encodeURIComponent(inviteToken)}`)
      .then((r) => r.json())
      .then(setInvite)
      .catch(() => setInvalid(true));
  }, [inviteToken]);

  useEffect(() => { if (token && invite) setLocation("/dashboard"); }, [token, invite, setLocation]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 8) return setError("Password must be at least 8 characters.");
    if (password !== confirm) return setError("The two passwords don't match.");
    setLoading(true);
    try {
      await acceptInvite(inviteToken, password);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4 py-12">
      <div className="w-full max-w-md">
        <div className="flex flex-col items-center gap-2 mb-8">
          <JJLogo className="h-10 w-16" />
          <h1 className="text-xl font-semibold tracking-tight">Jesus Journey</h1>
          <p className="text-sm text-muted-foreground text-center">Church &amp; Group Survey Portal</p>
        </div>
        <Card>
          {invalid ? (
            <>
              <CardHeader>
                <CardTitle className="text-lg">This invite link has expired</CardTitle>
                <CardDescription>Invite links work once and last 7 days.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4" data-testid="join-invalid">
                <ul className="text-sm text-muted-foreground list-disc pl-4 space-y-1.5">
                  <li><span className="text-foreground">Already chose your password?</span> Sign in with the email your invite was sent to.</li>
                  <li><span className="text-foreground">Not yet?</span> Ask your account holder, the person who created the church account, to sign in, choose Settings at the top right, scroll to Team and select Resend invite, or use Forgot password on the sign-in page and we'll send a fresh invite.</li>
                </ul>
                <p className="text-sm text-muted-foreground">Please don't create a new church account; your church already has one.</p>
                <Button className="w-full" onClick={() => setLocation("/church/login")} data-testid="button-join-to-login">Go to sign in</Button>
              </CardContent>
            </>
          ) : !invite ? (
            <CardContent className="py-10 text-center text-sm text-muted-foreground">Checking your invite…</CardContent>
          ) : (
            <>
              <CardHeader>
                <CardTitle className="text-lg" data-testid="join-title">Join {invite.churchName}</CardTitle>
                <CardDescription>
                  {invite.holderName} added you to your church's Jesus Journey account. Choose a password to finish. You'll go straight to the church dashboard.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleSubmit} className="space-y-4" data-testid="form-join-team">
                  <div className="rounded-lg border bg-muted/40 p-3 text-sm space-y-1">
                    <p><span className="text-muted-foreground">Name:</span> {invite.name}</p>
                    <p><span className="text-muted-foreground">Your sign-in email:</span> <span className="font-medium" data-testid="join-email">{invite.email}</span></p>
                    <p className="text-xs text-muted-foreground pt-1">Next time, sign in at the church sign-in page with this email and the password you choose now.</p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="join-password">Choose a password</Label>
                    <Input id="join-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoFocus data-testid="input-join-password" />
                    <p className="text-xs text-muted-foreground">At least 8 characters. This is your own password; nobody else on the team uses it.</p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="join-confirm">Type it again</Label>
                    <Input id="join-confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required minLength={8} data-testid="input-join-confirm" />
                  </div>
                  {/* Hidden username so password managers save the right email. */}
                  <input type="email" name="username" autoComplete="username" value={invite.email} readOnly hidden />
                  {error && <Alert variant="destructive" data-testid="alert-join-error"><AlertDescription>{error}</AlertDescription></Alert>}
                  <Button type="submit" className="w-full" disabled={loading} data-testid="button-join-submit">
                    {loading ? "Please wait..." : "Set password and open dashboard"}
                  </Button>
                </form>
              </CardContent>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
