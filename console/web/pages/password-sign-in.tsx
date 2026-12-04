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

function finishSignIn(accepted: string | undefined, onSignedIn: () => void) {
  if (accepted) {
    location.assign(accepted);
    return;
  }
  history.replaceState(history.state, "", "/console/");
  dispatchEvent(new PopStateEvent("popstate"));
  onSignedIn();
}

interface PasswordFormProps {
  onSignedIn: () => void;
  next?: string;
  secondary?: boolean;
  turnstileSiteKey?: string | null;
}

interface SignUpFormProps extends PasswordFormProps {
  source?: SignupSource;
  inviteCode?: string;
}

export function PasswordForm(props: PasswordFormProps) {
  return <EmailAuthForm {...props} mode="signin" />;
}

export function SignUpForm(props: SignUpFormProps) {
  return <EmailAuthForm {...props} mode="signup" />;
}

function EmailAuthForm({
  mode, onSignedIn, next, source, secondary = false, turnstileSiteKey, inviteCode,
}: SignUpFormProps & { mode: "signin" | "signup" }) {
  const signup = mode === "signup";
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [refused, setRefused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [challengeAttempt, setChallengeAttempt] = useState(0);
  const emailId = signup ? "signup-email" : "email";
  const passwordId = signup ? "signup-password" : "password";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (signup) {
      if (!email.trim() || password.length < MIN_PASSWORD) {
        setError(email.trim() ? `Use a password of at least ${MIN_PASSWORD} characters.` : "Enter your email and a password.");
        return;
      }
    } else if (!email.trim() || !password) {
      setError("Enter your email and password.");
      setRefused(false);
      return;
    }
    setBusy(true);
    setError("");
    if (!signup) setRefused(false);
    try {
      const challenge = turnstileSiteKey ? { turnstileToken } : {};
      const redirect = next ? { next } : {};
      const credentials = { email: email.trim(), password };
      const body = signup ? {
        ...credentials,
        ...challenge,
        ...(inviteCode ? { inviteCode } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...redirect,
        ...(source?.ref ? { ref: source.ref } : {}),
        ...(source?.from ? { from: source.from } : {}),
      } : { ...credentials, ...redirect, ...challenge };
      const result = await api<{ next?: string }>(signup ? "/console/auth/signup" : "/console/auth/password", { method: "POST", body });
      finishSignIn(result.next && result.next === next ? result.next : undefined, onSignedIn);
    } catch (caught) {
      setError((caught as Error).message);
      if (!signup) {
        setRefused(true);
        setPassword("");
      }
    } finally {
      setBusy(false);
      setChallengeAttempt(attempt => attempt + 1);
    }
  }

  // An account made with GitHub or Google may need to use those buttons to sign in.
  const errorDisplay = error && refused && secondary
    ? `${error} Signed up with GitHub or Google? Use those buttons above.`
    : error || undefined;

  return (
    <form onSubmit={submit} className="grid gap-4">
      <ErrorAlert error={errorDisplay} title={signup ? "Sign-up failed" : "Sign-in failed"} className="mb-0" />
      {signup && (
        <div className="grid gap-1.5">
          <Label htmlFor="signup-name" optional>Name</Label>
          <Input
            id="signup-name"
            type="text"
            autoComplete="name"
            value={name}
            onChange={event => setName(event.target.value)}
          />
        </div>
      )}
      <div className="grid gap-1.5">
        <Label htmlFor={emailId}>Email</Label>
        <Input
          id={emailId}
          type="email"
          autoComplete={signup ? "email" : "username"}
          value={email}
          onChange={event => setEmail(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={passwordId}>Password</Label>
        <Input
          id={passwordId}
          type="password"
          autoComplete={signup ? "new-password" : "current-password"}
          value={password}
          onChange={event => setPassword(event.target.value)}
        />
        {signup && <p className="text-muted-foreground text-xs">At least {MIN_PASSWORD} characters.</p>}
      </div>
      <Turnstile siteKey={turnstileSiteKey} action={mode} onToken={setTurnstileToken} resetKey={challengeAttempt} />
      <Button
        size="lg"
        type="submit"
        variant={secondary ? "outline" : "default"}
        className="w-full"
        disabled={busy || (signup && Boolean(turnstileSiteKey && !turnstileToken))}
      >
        {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
        {signup ? "Create account" : "Sign in with email"}
      </Button>
    </form>
  );
}
