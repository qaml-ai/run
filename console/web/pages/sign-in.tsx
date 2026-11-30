import { useState, type MouseEvent } from "react";
import { Github } from "lucide-react";
import { PixelButton } from "@/components/ui/pixel-button";
import { Separator } from "@/components/ui/separator";
import { AuthLayout } from "@/components/auth-layout";
import { ErrorAlert } from "@/components/common";
import { api, useApi } from "@/lib/api";
import { Turnstile } from "@/components/turnstile";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { startNext } from "@/lib/onboarding";
import { consoleLoginUrl, signupSource } from "@/lib/signup-source";
import { PasswordForm, SignUpForm } from "@/pages/password-sign-in";

/** Google's "G", in the button's color: the console is monochrome. */
function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
      <path d="M12 10.2v3.9h5.5c-.2 1.3-1.6 3.9-5.5 3.9-3.3 0-6-2.7-6-6.1s2.7-6.1 6-6.1c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.3 14.6 2.3 12 2.3 6.6 2.3 2.3 6.6 2.3 12s4.3 9.7 9.7 9.7c5.6 0 9.3-3.9 9.3-9.5 0-.6-.1-1.1-.2-1.6H12z" />
    </svg>
  );
}

type Mode = "signin" | "signup";
const MODE_PATHS: Record<Mode, string> = { signin: "/console/", signup: "/console/signup" };

export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const next =
    startNext(location.pathname, location.search) ??
    (new URLSearchParams(location.search).get("next") || undefined);
  const source = signupSource(location.search, document.referrer, location.origin);
  const methods = useApi<{
    github?: boolean;
    google?: boolean;
    password?: boolean;
    signup?: boolean;
    open?: boolean;
    signup_mode?: "open" | "oauth_only" | "invite";
    turnstile_site_key?: string | null;
  }>("/console/auth/methods");
  const [mode, setMode] = useState<Mode>(() => (location.pathname === MODE_PATHS.signup ? "signup" : "signin"));
  const choose = (chosen: Mode) => {
    history.replaceState(null, "", MODE_PATHS[chosen] + location.search);
    setMode(chosen);
  };

  const [inviteCode, setInviteCode] = useState(() => new URLSearchParams(location.search).get("invite") ?? "");
  const [turnstileToken, setTurnstileToken] = useState("");
  const [oauthError, setOauthError] = useState("");
  const [oauthAttempt, setOauthAttempt] = useState(0);
  const [oauthBusy, setOauthBusy] = useState(false);
  const siteKey = methods.data?.turnstile_site_key;
  const needsInvite = methods.data?.signup_mode === "invite";
  const waitingForTurnstile = Boolean(siteKey && !turnstileToken);
  const oauthDisabled = oauthBusy || waitingForTurnstile;
  async function startOAuth(event: MouseEvent<HTMLAnchorElement>, provider: "github" | "google") {
    if (oauthDisabled) { event.preventDefault(); return; }
    if (!siteKey && !needsInvite) return;
    event.preventDefault();
    setOauthBusy(true);
    setOauthError("");
    try {
      const result = await api<{ url: string }>(consoleLoginUrl(provider, next, source), {
        method: "POST", body: { ...source, next, inviteCode, turnstileToken },
      });
      location.assign(result.url);
    } catch (caught) {
      setOauthError(caught instanceof Error ? caught.message : "Could not start sign-in.");
      setOauthAttempt(attempt => attempt + 1);
      setOauthBusy(false);
    }
  }
  const providers = !!(methods.data?.github || methods.data?.google);
  const error = new URLSearchParams(location.search).get("error") ?? "";
  const shown: Mode = mode;

  return (
    <AuthLayout>
      <div className="flex flex-col gap-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <h1 className="text-xl font-semibold tracking-tight">
            {shown === "signup" ? "Create your camelRun account" : "camelRun"}
          </h1>
          {shown === "signin" && (
            <p className="text-muted-foreground text-sm text-balance">
              Sign in to manage your agents, model keys and API keys.
            </p>
          )}
        </div>

        <ErrorAlert error={oauthError || error || undefined} title="Sign-in failed" className="mb-0" />

        {needsInvite && (
          <div className="grid gap-1.5">
            <Label htmlFor="invite-code">Invite code <span className="text-muted-foreground">(new accounts)</span></Label>
            <Input id="invite-code" value={inviteCode} onChange={event => setInviteCode(event.target.value)} autoComplete="off" />
          </div>
        )}
        {shown === "signup" && !methods.data?.signup && (
          <p className="text-sm text-muted-foreground">Create your account with GitHub or Google using a verified primary email address.</p>
        )}
        {providers && (
          <div className="flex flex-col gap-3">
            <Turnstile siteKey={siteKey} action="signup" onToken={setTurnstileToken} resetKey={oauthAttempt} />
            {methods.data?.github && (
              <PixelButton
                size="hero"
                href={consoleLoginUrl("github", next, source)}
                onClick={(event: MouseEvent<HTMLAnchorElement>) => { void startOAuth(event, "github"); }}
                aria-disabled={oauthDisabled}
                tabIndex={oauthDisabled ? -1 : undefined}
                className={oauthDisabled ? "w-full opacity-50 pointer-events-none" : "w-full"}
              >
                <Github className="size-3.5" aria-hidden="true" />
                Continue with GitHub
              </PixelButton>
            )}
            {methods.data?.google && (
              <PixelButton
                size="hero"
                href={consoleLoginUrl("google", next, source)}
                onClick={(event: MouseEvent<HTMLAnchorElement>) => { void startOAuth(event, "google"); }}
                aria-disabled={oauthDisabled}
                tabIndex={oauthDisabled ? -1 : undefined}
                className={oauthDisabled ? "w-full opacity-50 pointer-events-none" : "w-full"}
              >
                <GoogleMark className="size-3.5" />
                Continue with Google
              </PixelButton>
            )}
            <p className="text-muted-foreground text-center text-xs text-balance">
              {needsInvite ? "New accounts require an operator-issued invite code." : "Signup with GitHub or Google requires a verified email address."}
            </p>
          </div>
        )}

        {methods.data?.password && (
          <>
            {providers && (
              <div className="text-muted-foreground flex items-center gap-3 text-xs">
                <Separator className="flex-1" />or<Separator className="flex-1" />
              </div>
            )}
            {shown === "signup" && methods.data?.signup ? (
              <SignUpForm onSignedIn={onSignedIn} next={next} source={source} turnstileSiteKey={siteKey} inviteCode={inviteCode} />
            ) : shown === "signin" ? (
              <PasswordForm onSignedIn={onSignedIn} next={next} secondary={providers} turnstileSiteKey={siteKey} />
            ) : null}
            {(providers || methods.data.signup || shown !== "signin") && (
              <p className="text-muted-foreground text-center text-sm">
                {shown === "signin" ? (
                  <>
                    New to camelRun?{" "}
                    <button
                      type="button"
                      className="text-foreground underline underline-offset-4"
                      onClick={() => choose("signup")}
                    >
                      {methods.data.signup ? "Sign up with email" : "Sign up"}
                    </button>
                  </>
                ) : (
                  <>
                    Have an account?{" "}
                    <button
                      type="button"
                      className="text-foreground underline underline-offset-4"
                      onClick={() => choose("signin")}
                    >
                      Sign in
                    </button>
                  </>
                )}
              </p>
            )}
          </>
        )}
      </div>
    </AuthLayout>
  );
}
