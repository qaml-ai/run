import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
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

function finishSignIn(accepted: string | undefined, onSignedIn: () => void) {
  if (accepted) {
    location.assign(accepted);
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
  /** A team invite's token: the server accepts it once you're in. */
  teamInvite?: string;
  /** Replaces the usual landing after sign-in; gets the server's answer. Throws to show an error. */
  finish?: (result: { next?: string }) => Promise<void> | void;
  submitLabel?: string;
  /** Focus the first field left to fill once shown (the email is already in): the name to sign up, else the password. */
  focusOnOpen?: boolean;
}

export function PasswordForm({
  onSignedIn,
  next,
  secondary = false,
  turnstileSiteKey,
  defaultEmail,
  teamInvite,
  finish,
  submitLabel = "Sign in with email",
  focusOnOpen = false,
}: {
  onSignedIn: () => void;
  next?: string;
  secondary?: boolean;
  turnstileSiteKey?: string | null;
} & InviteFormProps) {
  const [email, setEmail] = useState(defaultEmail ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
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
      const result = await api<{ next?: string }>("/console/auth/password", {
        method: "POST",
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
      <div className="grid gap-1.5">
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={event => setEmail(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="password">Password</Label>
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

export function SignUpForm({
  onSignedIn,
  next,
  source,
  secondary = false,
  turnstileSiteKey,
  inviteCode,
  defaultEmail,
  teamInvite,
  finish,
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
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [challengeAttempt, setChallengeAttempt] = useState(0);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!email.trim() || password.length < MIN_PASSWORD) {
      setError(email.trim() ? `Use a password of at least ${MIN_PASSWORD} characters.` : "Enter your email and a password.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<{ next?: string }>("/console/auth/signup", {
        method: "POST",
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
        },
      });
      if (finish) await finish(result);
      else finishSignIn(acceptedNext(result.next, next), onSignedIn);
    } catch (caught) {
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
      <div className="grid gap-1.5">
        <Label htmlFor="signup-email">Email</Label>
        <Input
          id="signup-email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={event => setEmail(event.target.value)}
        />
      </div>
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
        disabled={busy || Boolean(turnstileSiteKey && !turnstileToken)}
      >
        {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
        {submitLabel}
      </Button>
    </form>
  );
}
