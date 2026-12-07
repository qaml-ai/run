import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronDown, Hourglass, KeyRound, Loader2, Mail } from "lucide-react";
import { Address, AuthMessage, TextLink } from "@/components/auth-message";
import { AuthLayout } from "@/components/auth-layout";
import { ErrorAlert } from "@/components/common";
import { Turnstile } from "@/components/turnstile";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError, useApi } from "@/lib/api";
import { countdownLabel, RESEND_COOLDOWN_SECONDS, retryAfterOf, takeCarriedEmail, useCountdown } from "@/lib/account-email";
import { navigate } from "@/lib/router";

/**
 * `/console/forgot-password`, from "Forgot password?" on the sign-in form: an email and the Turnstile check, then
 * "Check your email", which reads the same whether or not the address has an account (an account that signs in with
 * Google or GitHub gets an email saying so). The sign-in page's `?next=` travels both ways.
 */

interface Methods {
  passwordReset?: boolean;
  turnstile_site_key?: string | null;
}

/** Ask for a reset email. The answer is the same for every well-formed address. */
async function requestReset(email: string, siteKey: string | null | undefined, turnstileToken: string) {
  await api("/console/auth/password/forgot", { method: "POST", body: { email, ...(siteKey ? { turnstileToken } : {}) } });
}

/**
 * A refused request, in words: which field to fix (`field`), what went wrong (`form`), or a rate limit (`limited`, how
 * many seconds; the button counts it down, so the words don't repeat it).
 */
export function forgotProblem(error: unknown): { field?: string; form?: string; limited?: number } {
  const status = error instanceof ApiError ? error.status : 0;
  if (status === 400) return { field: "Enter a valid email address." };
  if (status === 403) return { form: "We couldn't check that you're a person. Try again." };
  if (status === 429) return { limited: retryAfterOf(error) ?? RESEND_COOLDOWN_SECONDS };
  return { form: "The email didn't send. Try again." };
}

/** A rate limit isn't a failure of theirs, so it's said plainly, without red. */
const LIMITED_WORDS = "If we already sent you a link, the newest one still works.";

const backToSignIn = () => navigate(`sign-in${location.search}`);

export function ForgotPasswordPage() {
  const methods = useApi<Methods>("/console/auth/methods");
  const [email, setEmail] = useState(() => takeCarriedEmail());
  const [sentTo, setSentTo] = useState<string>();
  useEffect(() => {
    document.title = "Reset password · camelRun";
  }, []);
  // Self-hosted without email: nothing can be sent, so say so instead of a form that can't work.
  const unavailable = !!methods.data && methods.data.passwordReset !== true;
  const siteKey = methods.data?.turnstile_site_key;

  return (
    <AuthLayout anchor="top">
      {unavailable ? (
        <AuthMessage icon={<KeyRound />} title="Password reset isn't available" footer={<TextLink onClick={backToSignIn}>Back to sign in</TextLink>}>
          <p>This server can't send email, so it can't reset passwords. Ask whoever runs it for help.</p>
        </AuthMessage>
      ) : sentTo ? (
        <CheckEmail email={sentTo} siteKey={siteKey} onChangeEmail={() => setSentTo(undefined)} />
      ) : (
        <ForgotForm email={email} setEmail={setEmail} siteKey={siteKey} onSent={setSentTo} />
      )}
    </AuthLayout>
  );
}

function ForgotForm({ email, setEmail, siteKey, onSent }: {
  email: string;
  setEmail: (email: string) => void;
  siteKey?: string | null;
  onSent: (email: string) => void;
}) {
  const [problem, setProblem] = useState<string>();
  const [error, setError] = useState<string>();
  const [limited, setLimited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [challengeAttempt, setChallengeAttempt] = useState(0);
  const wait = useCountdown();
  const field = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const address = email.trim();
    setError(undefined);
    setLimited(false);
    if (!address) {
      setProblem("Enter your email.");
      field.current?.focus();
      return;
    }
    setProblem(undefined);
    setBusy(true);
    try {
      await requestReset(address, siteKey, turnstileToken);
      onSent(address);
    } catch (caught) {
      const words = forgotProblem(caught);
      setProblem(words.field);
      setError(words.form);
      if (words.limited) {
        setLimited(true);
        wait.start(words.limited);
      }
      if (words.field) field.current?.focus();
      setBusy(false);
      setChallengeAttempt(attempt => attempt + 1);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-2 text-center">
        <h1 className="text-xl/7 font-semibold tracking-tight text-balance">Reset your password</h1>
        <p className="text-muted-foreground text-sm/5 text-balance">Enter your account's email. We'll send you a link to choose a new password.</p>
      </div>
      <form onSubmit={submit} noValidate className="grid gap-4">
        <ErrorAlert error={error} title="No email sent" className="mb-0" />
        {limited && (
          <Alert role="status">
            <Hourglass />
            <AlertTitle>Too many tries</AlertTitle>
            <AlertDescription>{LIMITED_WORDS}</AlertDescription>
          </Alert>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="forgot-email">Email</Label>
          <Input
            ref={field}
            id="forgot-email"
            type="email"
            autoComplete="username"
            autoFocus={!email}
            value={email}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? "forgot-email-problem" : undefined}
            onChange={event => {
              setEmail(event.target.value);
              setProblem(undefined);
            }}
          />
          {problem && <p id="forgot-email-problem" role="alert" className="text-destructive text-xs/4">{problem}</p>}
        </div>
        <Turnstile siteKey={siteKey} action="password_reset" onToken={setTurnstileToken} resetKey={challengeAttempt} />
        {/* Waiting out a limit reads like Try again elsewhere: outlined, counting down. */}
        <Button
          size="lg"
          type="submit"
          variant={wait.left > 0 ? "outline" : "default"}
          className="w-full"
          disabled={busy || wait.left > 0 || Boolean(siteKey && !turnstileToken)}
        >
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
          {countdownLabel("Send reset link", wait.left)}
        </Button>
      </form>
      <p className="text-muted-foreground text-center text-sm">
        Remembered it? <TextLink onClick={backToSignIn}>Back to sign in</TextLink>
      </p>
    </div>
  );
}

/**
 * "Check your email": the same words for every address. "Didn't get it?", centred under them, opens the usual reasons
 * and Send again, which waits out the one-a-minute limit (and a 429's wait) before it can be used.
 */
function CheckEmail({ email, siteKey, onChangeEmail }: { email: string; siteKey?: string | null; onChangeEmail: () => void }) {
  const countdown = useCountdown();
  const [busy, setBusy] = useState(false);
  const [sentAgain, setSentAgain] = useState(false);
  const [error, setError] = useState<string>();
  const [turnstileToken, setTurnstileToken] = useState("");
  const [challengeAttempt, setChallengeAttempt] = useState(0);
  // The first email just went: another can follow in a minute. (Once, on arrival; `start` is new each render.)
  const { start } = countdown;
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start(RESEND_COOLDOWN_SECONDS);
  });

  async function sendAgain() {
    setBusy(true);
    setError(undefined);
    setSentAgain(false);
    try {
      await requestReset(email, siteKey, turnstileToken);
      setSentAgain(true);
      countdown.start(RESEND_COOLDOWN_SECONDS);
    } catch (caught) {
      const words = forgotProblem(caught);
      setError(words.limited ? `Too many tries. ${LIMITED_WORDS}` : words.form ?? words.field);
      if (words.limited) countdown.start(words.limited);
    } finally {
      setBusy(false);
      setChallengeAttempt(attempt => attempt + 1);
    }
  }

  return (
    <AuthMessage
      icon={<Mail />}
      title="Check your email"
      actions={
        <Collapsible className="border-t pt-4">
          <CollapsibleTrigger className="group/more text-foreground focus-visible:ring-ring focus-visible:ring-offset-background mx-auto flex cursor-pointer items-center gap-1.5 text-sm/5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
            Didn't get it?
            <ChevronDown className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/more:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="grid gap-4 pt-4">
              <ul className="text-muted-foreground grid list-disc gap-1.5 pl-4 text-[13px]/5 text-pretty marker:text-[var(--placeholder)]">
                <li>It can take a minute to arrive. Check your spam folder too.</li>
                <li>Signed up with Google or GitHub? The email says how you sign in.</li>
                <li>Typo? <TextLink onClick={onChangeEmail}>Use a different email</TextLink></li>
              </ul>
              <div className="grid gap-3">
                <Turnstile siteKey={siteKey} action="password_reset" onToken={setTurnstileToken} resetKey={challengeAttempt} />
                <Button
                  variant="outline"
                  className="w-full"
                  disabled={busy || countdown.left > 0 || Boolean(siteKey && !turnstileToken)}
                  onClick={() => void sendAgain()}
                >
                  {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
                  {countdownLabel("Send again", countdown.left)}
                </Button>
                <p aria-live="polite" className="text-muted-foreground text-center text-[13px]/5 text-pretty empty:hidden">
                  {error ?? (sentAgain ? "Sent. Use the link in the newest email." : "")}
                </p>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      }
      footer={<TextLink onClick={backToSignIn}>Back to sign in</TextLink>}
    >
      <p>
        If <Address>{email}</Address> has a camelRun account, a reset link is on its way. It works for 30 minutes.
      </p>
    </AuthMessage>
  );
}
