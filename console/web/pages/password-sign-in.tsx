import { useState, type FormEvent, type ReactNode } from "react";
import { Loader2, Lock } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, isUpdating } from "@/lib/api";
import { carryEmail, takeCarriedEmail } from "@/lib/account-email";
import { navigate } from "@/lib/router";
import { Turnstile } from "@/components/turnstile";
import type { SignupSource } from "@/lib/signup-source";

export const MIN_PASSWORD = 8;

/**
 * Where to go after signing in: the `next` this page asked for, or an MCP/OAuth consent the server resumed for this
 * browser (it remembers the authorize request that sent it to sign in, even once that `next` was lost).
 */
export function acceptedNext(returned: string | undefined, asked: string | undefined): string | undefined {
  if (!returned) return undefined;
  if (returned === asked) return returned;
  return returned.startsWith("/oauth/authorize?") && !/[\s\\]/.test(returned) ? returned : undefined;
}

export function finishSignIn(accepted: string | undefined, onSignedIn: () => void) {
  // A sign-in page can carry Freebuff's ad tag (ingress/console.ts). The signed-in console then loads as a new page,
  // which the ingress serves without it, so the third-party script never runs next to the account.
  if (accepted || document.querySelector('script[src^="https://freebuff.com/"]') || "freebuff" in window) {
    location.assign(accepted ?? "/console/");
    return;
  }
  history.replaceState(history.state, "", "/console/");
  dispatchEvent(new PopStateEvent("popstate"));
  onSignedIn();
}

/** What an invite page adds to the email forms: the invited address, the invite itself, and where to go after. */
interface InviteFormProps {
  /** The email field starts with this address (an invite's). */
  defaultEmail?: string;
  /** Keep the email at `defaultEmail`: an invite works only for the address it was sent to. */
  lockEmail?: boolean;
  /** A team invite's token: the server accepts it once you're in. */
  teamInvite?: string;
  /** Replaces the usual landing after sign-in; gets the server's answer. Throws to show an error. */
  finish?: (result: { next?: string; pendingVerification?: boolean }) => Promise<void> | void;
  /** Gets a refusal first; true when it took care of it (the form then shows no error). */
  onRefused?: (caught: unknown) => boolean;
  /** A line under the button: what happens next. */
  footnote?: ReactNode;
  submitLabel?: string;
  /** Focus the first field left to fill once shown (the email is already in): the name to sign up, else the password. */
  focusOnOpen?: boolean;
  /** Sign-in offers "Forgot password?" beside the Password label, opening this page (a console path). */
  forgotPasswordHref?: string;
}

/** The email field; locked to the invited address, it reads as set (a lock, read-only) but still fills password managers. */
function EmailField({ id, autoComplete, value, onChange, locked }: {
  id: string;
  autoComplete: string;
  value: string;
  onChange: (value: string) => void;
  locked?: boolean;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>Email</Label>
      <div className="relative">
        <Input
          id={id}
          type="email"
          autoComplete={autoComplete}
          value={value}
          readOnly={locked}
          aria-describedby={locked ? `${id}-locked` : undefined}
          className={locked ? "bg-muted/60 dark:bg-muted/40 cursor-default pr-8 focus-visible:border-input focus-visible:ring-0" : undefined}
          onChange={event => onChange(event.target.value)}
        />
        {locked && (
          <>
            <Lock aria-hidden="true" className="text-muted-foreground pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2" />
            <span id={`${id}-locked`} className="sr-only">The invite is for this address.</span>
          </>
        )}
      </div>
    </div>
  );
}

export function PasswordForm({
  onSignedIn,
  next,
  secondary = false,
  turnstileSiteKey,
  defaultEmail,
  lockEmail = false,
  teamInvite,
  finish,
  onRefused,
  submitLabel = "Sign in with email",
  focusOnOpen = false,
  forgotPasswordHref,
  forgotPassword = false,
}: {
  onSignedIn: () => void;
  next?: string;
  secondary?: boolean;
  turnstileSiteKey?: string | null;
  /** Offer "Forgot password?" (the server can send reset emails), keeping this page's `?next=`. */
  forgotPassword?: boolean;
} & InviteFormProps) {
  // "Sign in as …" from a verification link fills in the address it was for, unless an invite sets it.
  const [email, setEmail] = useState(() => defaultEmail ?? takeCarriedEmail());
  const forgotHref = forgotPasswordHref ?? (forgotPassword ? `/console/forgot-password${location.search}` : undefined);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | { message: string }>("");
  // The server turned the email and password down (not just an empty form).
  const [refused, setRefused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [challengeAttempt, setChallengeAttempt] = useState(0);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      setRefused(false);
      return;
    }
    setBusy(true);
    setError("");
    setRefused(false);
    try {
      const result = await api<{ next?: string; pendingVerification?: boolean }>("/console/auth/password", {
        method: "POST", manualRetry: !!turnstileSiteKey,
        body: {
          email: email.trim(),
          password,
          ...(next ? { next } : {}),
          ...(teamInvite ? { teamInvite } : {}),
          ...(turnstileSiteKey ? { turnstileToken } : {}),
        },
      });
      if (finish) await finish(result);
      else finishSignIn(acceptedNext(result.next, next), onSignedIn);
    } catch (caught) {
      if (isUpdating(caught)) return setError(caught);
      if (onRefused?.(caught)) return;
      setError((caught as Error).message);
      setRefused(true);
      setPassword("");
    } finally {
      setBusy(false);
      setChallengeAttempt(attempt => attempt + 1);
    }
  }

  // An account made with GitHub or Google has no password: point back at those buttons when sign-in is refused.
  const errorDisplay = error && refused && secondary
    ? `${error} Signed up with GitHub or Google? Use those buttons above.`
    : error || undefined;

  return (
    <form onSubmit={submit} className="grid gap-4">
      <ErrorAlert error={errorDisplay} title="Sign-in failed" className="mb-0" />
      <EmailField id="email" autoComplete="username" value={email} onChange={setEmail} locked={lockEmail && !!defaultEmail} />
      <div className="grid gap-1.5">
        {forgotHref ? (
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="password">Password</Label>
            <ForgotPasswordLink href={forgotHref} email={email} />
          </div>
        ) : (
          <Label htmlFor="password">Password</Label>
        )}
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          autoFocus={focusOnOpen}
          value={password}
          onChange={event => setPassword(event.target.value)}
        />
      </div>
      <Turnstile siteKey={turnstileSiteKey} action="signin" onToken={setTurnstileToken} resetKey={challengeAttempt} />
      {/* Under GitHub and Google it's the plain second choice; alone, it's the primary. */}
      <Button
        size="lg"
        type="submit"
        variant={secondary ? "outline" : "default"}
        className="w-full"
        disabled={busy}
      >
        {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
        {submitLabel}
      </Button>
    </form>
  );
}

/**
 * "Forgot password?" beside the Password label: the reset request opens with the email typed so far. A link, so it can
 * open in a new tab too (without the email then).
 */
export function ForgotPasswordLink({ href, email }: { href: string; email: string }) {
  return (
    <a
      href={href}
      onClick={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        carryEmail(email);
        navigate(href.replace(/^\/console\//, ""));
      }}
      className="text-muted-foreground hover:text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring text-[13px]/5 underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      Forgot password?
    </a>
  );
}

export function SignUpForm({
  onSignedIn,
  next,
  source,
  secondary = false,
  turnstileSiteKey,
  inviteCode,
  defaultEmail,
  lockEmail = false,
  teamInvite,
  finish,
  onRefused,
  footnote,
  submitLabel = "Create account",
  focusOnOpen = false,
}: {
  onSignedIn: () => void;
  next?: string;
  source?: SignupSource;
  /** GitHub and Google sit above it, so email is the second choice. */
  secondary?: boolean;
  turnstileSiteKey?: string | null;
  inviteCode?: string;
} & InviteFormProps) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState(defaultEmail ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | { message: string }>("");
  const [busy, setBusy] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [challengeAttempt, setChallengeAttempt] = useState(0);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!email.trim() || password.length < MIN_PASSWORD) {
      setError(email.trim() ? `Use a password of at least ${MIN_PASSWORD} characters.` : "Enter your email and a password.");
      return;
    }
    if (turnstileSiteKey && !turnstileToken) {
      setError("Still checking verification. Wait a second and try again.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<{ next?: string; pendingVerification?: boolean }>("/console/auth/signup", {
        method: "POST", manualRetry: !!turnstileSiteKey,
        body: {
          email: email.trim(),
          password,
          ...(turnstileSiteKey ? { turnstileToken } : {}),
          ...(inviteCode ? { inviteCode } : {}),
          ...(teamInvite ? { teamInvite } : {}),
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(next ? { next } : {}),
          ...(source?.ref ? { ref: source.ref } : {}),
          ...(source?.from ? { from: source.from } : {}),
          ...(source?.bfcid ? { bfcid: source.bfcid } : {}),
        },
      });
      if (finish) await finish(result);
      else finishSignIn(acceptedNext(result.next, next), onSignedIn);
    } catch (caught) {
      if (isUpdating(caught)) return setError(caught);
      if (onRefused?.(caught)) return;
      setError((caught as Error).message);
    } finally {
      setBusy(false);
      setChallengeAttempt(attempt => attempt + 1);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4">
      <ErrorAlert error={error || undefined} title="Sign-up failed" className="mb-0" />
      <div className="grid gap-1.5">
        <Label htmlFor="signup-name" optional>Name</Label>
        <Input
          id="signup-name"
          type="text"
          autoComplete="name"
          autoFocus={focusOnOpen}
          value={name}
          onChange={event => setName(event.target.value)}
        />
      </div>
      <EmailField id="signup-email" autoComplete="email" value={email} onChange={setEmail} locked={lockEmail && !!defaultEmail} />
      <div className="grid gap-1.5">
        <Label htmlFor="signup-password">Password</Label>
        <Input
          id="signup-password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={event => setPassword(event.target.value)}
        />
        <p className="text-muted-foreground text-xs">At least {MIN_PASSWORD} characters.</p>
      </div>
      <Turnstile siteKey={turnstileSiteKey} action="signup" onToken={setTurnstileToken} resetKey={challengeAttempt} />
      <Button
        size="lg"
        type="submit"
        variant={secondary ? "outline" : "default"}
        className="w-full"
        disabled={busy}
      >
        {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
        {submitLabel}
      </Button>
      {footnote && <p className="text-muted-foreground -mt-1 text-center text-xs/4 text-balance">{footnote}</p>}
    </form>
  );
}
