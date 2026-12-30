import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { JJLogo } from "@/lib/logo";
import { useChurchAuth, churchApiRequest } from "@/lib/churchAuth";
import { friendlyError } from "@/lib/friendlyError";

export function ChurchAuth({ initialMode = "login" }: { initialMode?: "login" | "signup" }) {
  const [, setLocation] = useLocation();
  const { token, signup, login, sessionEnded } = useChurchAuth();
  const [mode, setMode] = useState<"login" | "signup" | "forgot">(initialMode);
  const [notice, setNotice] = useState<string | null>(sessionEnded ? "You were signed out. Please sign in again to continue." : null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [name, setName] = useState("");
  const [contactName, setContactName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [region, setRegion] = useState("");
  const [password, setPassword] = useState("");
  // A movement's invitation link fills this in: #/church/signup?code=MOVE-XXXXXX
  const [movementCode, setMovementCode] = useState(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("code") ?? "");
  // Set when sign-up finds a church with the same name already on Jesus Journey.
  const [nameExists, setNameExists] = useState(false);

  // Navigate only once the auth context has actually committed the new
  // token, instead of navigating immediately after the async call resolves.
  // Navigating imperatively right after signup()/login() could race ahead of
  // the ChurchAuthProvider state update, causing ChurchDashboard's
  // `if (!token) setLocation("/church")` guard to bounce back here on the
  // first attempt (fixed by requiring a real, committed token before we
  // navigate at all).
  useEffect(() => {
    if (token) {
      setLocation("/dashboard");
    }
  }, [token, setLocation]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      if (mode === "forgot") {
        const res = await churchApiRequest(null, "POST", "/api/churches/forgot-password", { email });
        const json = await res.json();
        setNotice(json.message ?? "If an account uses that email, we've sent a link to reset the password.");
        return;
      }
      if (mode === "signup") {
        if (password.length < 8) {
          throw new Error("Password must be at least 8 characters.");
        }
        try {
          await signup({ name, primaryContactName: contactName, primaryContactEmail: email, primaryContactPhone: phone, region, password, confirmDifferentChurch: nameExists, movementCode: movementCode.trim() || undefined });
        } catch (err: any) {
          if (String(err?.message ?? "").includes("CHURCH_NAME_EXISTS")) { setNameExists(true); return; }
          throw err;
        }
      } else {
        await login(email, password);
      }
      // Navigation happens in the effect above once `token` updates.
    } catch (err: any) {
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
          <CardHeader>
            <CardTitle className="text-lg">{mode === "signup" ? "Create your church account" : mode === "forgot" ? "Reset your password" : "Church sign in"}</CardTitle>
            <CardDescription>
              {mode === "signup"
                ? "For a church that is new to Jesus Journey. The free account lets you explore a survey plan; a separate purchase activates each survey."
                : mode === "forgot"
                ? "Enter the email you sign in with. Team members: use the email your invite was sent to."
                : "Everyone signs in with their own email and password: the account holder and any team members they've added."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {mode === "login" && (
              <div className="mb-5 rounded-lg border bg-muted/40 p-3 text-sm space-y-2" data-testid="signin-help">
                <p className="font-medium">Joining your church's account?</p>
                <ul className="space-y-1.5 text-muted-foreground list-disc pl-4">
                  <li><span className="text-foreground">Invited by email?</span> Open the invite from Jesus Journey and choose your password there first. Then sign in here with that email.</li>
                  <li><span className="text-foreground">Your church already has an account?</span> Please don't create a new one. Ask your account holder, the person who created the account, to add you. After signing in, they choose <span className="text-foreground">Settings</span> at the top right, then scroll to <span className="text-foreground">Team</span>.</li>
                </ul>
              </div>
            )}
            {mode === "signup" && !nameExists && (
              <Alert className="mb-5" data-testid="signup-existing-church-note">
                <AlertDescription>
                  <span className="font-medium">Is your church already on Jesus Journey?</span> Don't create a second account. Ask your account holder, the person who created it, to add you. After signing in, they choose Settings at the top right, then scroll to Team. You'll get an invite email with your own sign-in.
                </AlertDescription>
              </Alert>
            )}
            {mode === "signup" && nameExists && (
              <Alert className="mb-5 border-amber-500/60 bg-amber-50 dark:bg-amber-950/30" data-testid="alert-church-name-exists">
                <AlertDescription className="space-y-2">
                  <p className="font-medium">A church named “{name}” already has a Jesus Journey account.</p>
                  <p>If you're part of that church, please don't create a new account. Ask your account holder, the person who created it, to add you: after signing in, they choose Settings at the top right, then scroll to Team. If you're not sure who that is, write to admin@jesusjourney.life and we'll connect you.</p>
                  <p>If this really is a different church, select Create account again to continue.</p>
                </AlertDescription>
              </Alert>
            )}
            <form onSubmit={handleSubmit} className="space-y-4" data-testid="form-church-auth">
              {mode === "signup" && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="church-name">Church or group name</Label>
                    <Input id="church-name" value={name} onChange={(e) => { setName(e.target.value); setNameExists(false); }} required data-testid="input-church-name" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="contact-name">Primary contact name</Label>
                    <Input id="contact-name" value={contactName} onChange={(e) => setContactName(e.target.value)} required data-testid="input-contact-name" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="region">Region (optional)</Label>
                    <Input id="region" value={region} onChange={(e) => setRegion(e.target.value)} placeholder="e.g. British Columbia" data-testid="input-region" />
                  </div>
                </>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="email">Email</Label>
                <Input id="email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required data-testid="input-email" />
              </div>
              {mode === "signup" && (
                <div className="space-y-1.5">
                  <Label htmlFor="phone">Phone (optional)</Label>
                  <Input id="phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="e.g. (604) 555-0132" data-testid="input-phone" />
                </div>
              )}
              {mode === "signup" && (
                <div className="space-y-1.5">
                  <Label htmlFor="movement-code">Has your movement or network given you a code? (optional)</Label>
                  <Input id="movement-code" value={movementCode} onChange={(e) => setMovementCode(e.target.value)} placeholder="MOVE-XXXXXX" autoCapitalize="characters" autoComplete="off" aria-describedby="movement-code-help" data-testid="input-movement-code" />
                  <p id="movement-code-help" className="text-xs text-muted-foreground leading-relaxed">Enter it here. Your church will receive its own reports as usual. Your combined results will also be added, without your church's name, to your movement's overall report.</p>
                </div>
              )}
              {mode !== "forgot" && (
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor="password">Password</Label>
                  {mode === "login" && (
                    <button type="button" className="text-xs text-primary underline underline-offset-2" onClick={() => { setMode("forgot"); setError(null); setNotice(null); }} data-testid="link-forgot-password">
                      Forgot password?
                    </button>
                  )}
                </div>
                <Input id="password" type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={mode === "signup" ? 8 : undefined} data-testid="input-password" />
                {mode === "signup" && <p className="text-xs text-muted-foreground">At least 8 characters.</p>}
              </div>
              )}

              {error && (
                <Alert variant="destructive" data-testid="alert-auth-error">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              {notice && (
                <Alert data-testid="alert-auth-notice">
                  <AlertDescription>{notice}</AlertDescription>
                </Alert>
              )}

              <Button type="submit" className="w-full" disabled={loading} data-testid="button-submit-auth">
                {loading ? "Please wait..." : mode === "signup" ? (nameExists ? "Create account for a different church" : "Create account") : mode === "forgot" ? "Email me a reset link" : "Sign in"}
              </Button>
            </form>

            <div className="mt-4 text-center text-sm text-muted-foreground">
              {mode === "forgot" ? (
                <button className="text-primary underline underline-offset-2" onClick={() => { setMode("login"); setError(null); setNotice(null); }} data-testid="link-forgot-back">
                  Back to sign in
                </button>
              ) : mode === "signup" ? (
                <>
                  Already have an account?{" "}
                  <button className="text-primary underline underline-offset-2" onClick={() => { setMode("login"); setError(null); }} data-testid="link-switch-login">
                    Sign in
                  </button>
                </>
              ) : (
                <>
                  New church to Jesus Journey?{" "}
                  <button className="text-primary underline underline-offset-2" onClick={() => { setMode("signup"); setError(null); }} data-testid="link-switch-signup">
                    Create a church account
                  </button>
                </>
              )}
            </div>
          </CardContent>
        </Card>

        <div className="mt-6 text-center space-y-2">
          <div>
            <button className="text-sm text-muted-foreground underline underline-offset-2" onClick={() => setLocation("/movement/login")} data-testid="link-movement-login">
              Leading a movement or network? Go to movement sign-in
            </button>
          </div>
          <div>
            <button
              className="text-sm text-muted-foreground underline underline-offset-2"
              onClick={() => setLocation("/")}
              data-testid="link-back-individual"
            >
              Just taking the survey for yourself? Start here
            </button>
          </div>
          <div>
            <a
              href="https://jesusjourney.life"
              className="text-sm text-muted-foreground underline underline-offset-2"
              data-testid="link-back-info-site"
            >
              ← Back to jesusjourney.life
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
