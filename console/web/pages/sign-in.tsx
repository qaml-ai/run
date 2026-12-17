import { useState, type MouseEvent } from "react";
import { Github } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PixelButton } from "@/components/ui/pixel-button";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { AuthLayout } from "@/components/auth-layout";
import { GoogleMark } from "@/components/ui/logo";
import { ErrorAlert } from "@/components/common";
import { api, useApi } from "@/lib/api";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { redirectFor } from "@/lib/nav";
import { usePath } from "@/lib/router";
import { startNext } from "@/lib/onboarding";
import { consoleLoginUrl, signupSource } from "@/lib/signup-source";
import { PasswordForm, SignUpForm } from "@/pages/password-sign-in";
import { isUpdatingCode } from "../../../v2/shared/updating";

/**
 * The words for a failed sign-in. The server sends a short sentence ("GitHub sign-in was cancelled"); an identity
 * provider can send a bare code (`access_denied`). Codes never reach the page; sentences end with a period and say
 * what to do next.
 */
export function signInError(raw: string, { email = false, lostApp = false }: { email?: boolean; lostApp?: boolean } = {}): string {
  const text = raw.trim();
  if (!text || isUpdatingCode(text)) return "";
  const again = email ? "Try again, or sign in with email." : "Try again.";
  const provider = (name: string) => (name.toLowerCase() === "github" ? "GitHub" : "Google");
  const cancelled = /^(github|google) sign-in was cancelled/i.exec(text);
  if (cancelled) return `${provider(cancelled[1])} sign-in was cancelled. ${again}`;
  const unavailable = /^(github|google) sign-in is not configured/i.exec(text);
  if (unavailable) return `${provider(unavailable[1])} sign-in isn't available right now.${email ? " Sign in with email instead." : ""}`;
  if (/^sign-in expired or was tampered with/i.test(text)) {
    // Without `next`, an app's connection (ChatGPT, Codex, Claude) that sent the visitor here is gone from this page.
    return lostApp
      ? "Your sign-in expired before it finished. Try again. Connecting ChatGPT, Codex or Claude? Start the connection again from that app."
      : "Your sign-in expired before it finished. Try again.";
  }
  if (text === "access_denied") return `Sign-in was cancelled. ${again}`;
  if (/^[a-z0-9_.-]+$/i.test(text)) return `Sign-in didn't finish. ${again}`;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** The provider's one-use code was already exchanged. Offer a fresh sign-in. */
export function SignInNotice({ code, error, title }: { code?: string | null; error?: string; title?: string }) {
  if (!error && isUpdatingCode(code)) {
    return <p role="status" className="text-muted-foreground text-center text-sm">Updating, back in a minute. Please sign in again shortly.</p>;
  }
  return <ErrorAlert error={error} title={title} className="mb-0" />;
}

type Mode = "signin" | "signup";
const MODE_PATHS: Record<Mode, string> = { signin: "/console/", signup: "/console/signup" };

function withPreview(next: string | undefined, preview: string) {
  const home = `/console/?preview=${preview}`;
  if (!next) return home;
  // OAuth consent and ops destinations must travel unchanged.
  if (/^\/(oauth\/authorize\?|ops(?:\/|$))/.test(next)) return next;
  if (!/^\/console(?:\/(?!\/)[^\s\\]*)?$/.test(next)) return home;
  const url = new URL(next, location.origin);
  if (url.pathname === "/console") url.pathname = "/console/";
  if (!url.pathname.startsWith("/console/") || url.pathname.startsWith("/console//")) return home;
  url.searchParams.set("preview", preview);
  return url.pathname + url.search + url.hash;
}

export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const query = new URLSearchParams(location.search);
  // Keep direct links from docs and old Settings bookmarks through provider sign-in.
  const path = usePath();
  const destination = redirectFor(path, location.search, location.hash) ?? path + location.search + location.hash;
  // Carry a pending preview switch through sign-in without storing anything before we know the person.
  const preview = query.get("preview");
  const switching = preview === "on" || preview === "off";
  const pageNext = switching && path === "sign-in" ? `/console/?preview=${preview}`
    : switching || /^(api-keys|models)(?:[?#]|$)/.test(destination) ? `/console/${destination}` : undefined;
  const start = startNext(location.pathname, location.search);
  const destinationNext = start || query.get("next") || pageNext;
  const next = switching ? withPreview(destinationNext, preview) : destinationNext;
  const source = signupSource(location.search, document.referrer, location.origin);
  const methods = useApi<{
    github?: boolean;
    google?: boolean;
    password?: boolean;
    signup?: boolean;
    open?: boolean;
    signup_mode?: "open" | "oauth_only" | "invite";
    turnstile_site_key?: string | null;
    /** The server can email reset links: offer "Forgot password?". */
    passwordReset?: boolean;
  }>("/console/auth/methods");
  const [mode, setMode] = useState<Mode>(() => {
    const fromProductHunt = source.ref?.toLowerCase() === "producthunt" && !query.get("error") && !next?.startsWith("/oauth/authorize");
    return location.pathname === MODE_PATHS.signup || fromProductHunt ? "signup" : "signin";
  });
  const choose = (chosen: Mode) => {
    if (pageNext && !query.has("next")) query.set("next", pageNext);
    history.replaceState(history.state, "", MODE_PATHS[chosen] + (pageNext ? `?${query}` : location.search));
    setMode(chosen);
  };

  const [inviteCode, setInviteCode] = useState(() => query.get("invite") ?? "");
  const [oauthError, setOauthError] = useState("");
  const [oauthBusy, setOauthBusy] = useState(false);
  const siteKey = methods.data?.turnstile_site_key;
  const needsInvite = methods.data?.signup_mode === "invite";
  const oauthDisabled = oauthBusy;
  async function startOAuth(event: MouseEvent<HTMLAnchorElement>, provider: "github" | "google") {
    if (oauthDisabled) { event.preventDefault(); return; }
    if (!needsInvite) return;
    event.preventDefault();
    setOauthBusy(true);
    setOauthError("");
    try {
      const result = await api<{ url: string }>(consoleLoginUrl(provider, next, source), {
        method: "POST", body: { ...source, next, inviteCode },
      });
      location.assign(result.url);
    } catch (caught) {
      setOauthError(caught instanceof Error ? caught.message : "Could not start sign-in.");
      setOauthBusy(false);
    }
  }
  const providers = !!(methods.data?.github || methods.data?.google);
  const error = signInError(query.get("error") ?? "", { email: !!methods.data?.password, lostApp: !next });
  const shown: Mode = mode;

  return (
    <AuthLayout anchor="top">
      <div className="flex flex-col gap-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <h1 className="text-xl/7 font-semibold tracking-tight text-balance">
            {shown === "signup" ? "Create your camelRun account" : "Sign in to camelRun"}
          </h1>
          <p className="text-muted-foreground text-sm/5 text-balance">
            {shown === "signin"
              ? "Sign in or create an account to host AI agents that remember."
              : "Host AI agents that remember, and run them from your code."}
          </p>
        </div>

        <SignInNotice code={query.get("error")} error={oauthError || error || undefined} title="Sign-in didn't finish" />

        {methods.loading && !methods.data && (
          <div className="flex flex-col gap-6" aria-busy="true">
            <div className="flex flex-col gap-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <div className="flex flex-col items-center gap-1.5 pt-0.5">
                <Skeleton className="h-3 w-64 max-w-full" />
                <Skeleton className="h-3 w-40" />
              </div>
            </div>
            <Separator />
            <div className="grid gap-4">
              <div className="grid gap-1.5">
                <Skeleton className="h-4 w-12" />
                <Skeleton className="h-8 w-full" />
              </div>
              <div className="grid gap-1.5">
                <Skeleton className="h-4 w-16" />
                <Skeleton className="h-8 w-full" />
              </div>
              <Skeleton className="h-10 w-full" />
            </div>
          </div>
        )}
        {methods.error && !methods.data && (
          <div className="flex flex-col gap-3">
            <ErrorAlert error={methods.error} title="Could not load sign-in options" className="mb-0" />
            <Button type="button" variant="outline" onClick={() => void methods.reload()}>Try again</Button>
          </div>
        )}
        {needsInvite && (
          <div className="grid gap-1.5">
            <Label htmlFor="invite-code">Invite code <span className="text-muted-foreground">(new accounts)</span></Label>
            <Input id="invite-code" value={inviteCode} onChange={event => setInviteCode(event.target.value)} autoComplete="off" />
          </div>
        )}
        {methods.data && shown === "signup" && !methods.data.signup && (
          <p className="text-muted-foreground text-sm/5">Create your account with GitHub or Google.</p>
        )}
        {providers && (
          <div className="flex flex-col gap-3">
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
              {needsInvite
                ? "New accounts require an operator-issued invite code."
                : <>New accounts include <span className="font-mono">$1</span> starter credit, plus <span className="font-mono">$5</span> for running time (100 hours) with your own model key. No card needed.</>}
            </p>
          </div>
        )}

        {methods.data?.password && (
          <>
            {providers && (
              <div className="text-muted-foreground flex items-center gap-3 text-xs">
                <Separator className="flex-1" />or email<Separator className="flex-1" />
              </div>
            )}
            {shown === "signup" && methods.data?.signup ? (
              <SignUpForm onSignedIn={onSignedIn} next={next} source={source} secondary={providers} turnstileSiteKey={siteKey} inviteCode={inviteCode} />
            ) : shown === "signin" ? (
              <PasswordForm onSignedIn={onSignedIn} next={next} secondary={providers} turnstileSiteKey={siteKey} forgotPassword={!!methods.data?.passwordReset} />
            ) : null}
            {(providers || methods.data.signup || shown !== "signin") && (
              <p className="text-muted-foreground text-center text-sm">
                {shown === "signin" ? (
                  <>
                    New to camelRun?{" "}
                    <button
                      type="button"
                      className="text-foreground cursor-pointer underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                      onClick={() => choose("signup")}
                    >
                      Create an account
                    </button>
                  </>
                ) : (
                  <>
                    Have an account?{" "}
                    <button
                      type="button"
                      className="text-foreground cursor-pointer underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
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
