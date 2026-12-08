import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, CircleAlert, Clock, Hourglass, KeyRound, Link2Off, Loader2, Mails } from "lucide-react";
import { Address, AuthMessage, RetryButton, TextLink } from "@/components/auth-message";
import { AuthLayout } from "@/components/auth-layout";
import { ErrorAlert } from "@/components/common";
import { PasswordInput } from "@/components/password-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api";
import {
  carryEmail, countdownLabel, INVITER_NAME_MAX, MAX_PASSWORD, nextParam, RESET_LINK_STATUSES, rememberPasswordChanged, retryAfterOf,
  safeNext, shortName, staysInConsole, useCountdown, type ResetAnswer, type ResetCheck, type ResetLinkStatus,
} from "@/lib/account-email";
import { navigate } from "@/lib/router";
import { MIN_PASSWORD } from "@/pages/password-sign-in";

/**
 * `/console/reset-password/<token>`, from the reset email. It checks the link on load (a check never spends it), asks
 * for a new password, and saving signs the person in: the console then says, once, that other sessions ended and that
 * API keys and agents keep working. Works signed in or out.
 */

const checking = new Map<string, Promise<ResetCheck>>();
function checkOnce(token: string): Promise<ResetCheck> {
  let pending = checking.get(token);
  if (!pending) {
    pending = api<ResetCheck>("/console/auth/password/reset/check", { method: "POST", body: { token } });
    checking.set(token, pending);
    pending.catch(() => checking.delete(token));
  }
  return pending;
}

/** The link's status from a refused save: the error's code names it (`expired`, `reset_link_used`), else 410 or 404. */
export function linkStatusOf(error: unknown): ResetLinkStatus | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const named = RESET_LINK_STATUSES.find(status => error.code === status || !!error.code?.endsWith(`_${status}`));
  if (named) return named;
  return error.status === 410 ? "expired" : error.status === 404 ? "invalid" : undefined;
}

/** What's wrong with a new password, in the words under the field; undefined when it's fine. */
export function passwordProblem(password: string): string | undefined {
  if (!password) return "Enter a new password.";
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return `Use ${MAX_PASSWORD} characters or fewer.`;
  return undefined;
}

/** Why the link couldn't be checked: rate limited (the link is fine), unavailable, or anything else. */
function CheckProblem({ error, wait, onRetry }: { error: unknown; wait: number; onRetry: () => void }) {
  const status = error instanceof ApiError ? error.status : 0;
  const limited = status === 429;
  return (
    <AuthMessage
      icon={limited ? <Hourglass /> : <CircleAlert />}
      title={limited ? "Too many tries" : "Something went wrong"}
      actions={<RetryButton wait={wait} onRetry={onRetry} />}
      footer={backToSignIn}
    >
      <p>
        {limited
          ? "Your link still works once the wait is over."
          : status === 503 ? "Password reset isn't available right now." : "We couldn't open your reset link."}
      </p>
    </AuthMessage>
  );
}

/** Signed out elsewhere, said so nobody fears for what's running. */
const SESSIONS_ENDED = "You're signed in here and signed out in other browsers. Your API keys and agents keep working.";

type State =
  | { kind: "checking" }
  | { kind: "valid"; email: string }
  /** The link can't be used; `email` when the check had named it, `unsaved` when a save found out. */
  | { kind: "link"; status: ResetLinkStatus; email?: string; unsaved?: boolean }
  | { kind: "error"; error: unknown }
  /** Saved, and `next` leaves the console (an app's sign-in): say it here before going on. */
  | { kind: "done"; next: string }
  /** Saved, but the team this signup was invited to couldn't take them yet, so nobody is signed in. */
  | { kind: "notJoined"; answer: ResetAnswer };

export function ResetPasswordPage({ token }: { token: string }) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);
  const wait = useCountdown();
  useEffect(() => {
    document.title = "Reset password · camelRun";
  }, []);
  useEffect(() => {
    let live = true;
    setState({ kind: "checking" });
    checkOnce(token).then(
      check => live && setState(check.status === "valid" ? { kind: "valid", email: check.email } : { kind: "link", status: check.status }),
      error => {
        if (!live) return;
        setState({ kind: "error", error });
        const seconds = retryAfterOf(error);
        if (seconds) wait.start(seconds);
      },
    );
    return () => {
      live = false;
    };
    // A new countdown only follows a new attempt, so `wait` isn't a dependency.
  }, [token, attempt]);

  return (
    <AuthLayout anchor="top">
      {state.kind === "checking" ? (
        <AuthMessage icon={<Loader2 className="animate-spin" />} title="Checking your link…" focus={false} />
      ) : state.kind === "valid" ? (
        <NewPasswordForm
          token={token}
          email={state.email}
          onLink={status => setState({ kind: "link", status, email: state.email, unsaved: true })}
          onDone={next => setState({ kind: "done", next })}
          onNotJoined={answer => setState({ kind: "notJoined", answer })}
        />
      ) : state.kind === "link" ? (
        <LinkProblem status={state.status} email={state.email} unsaved={state.unsaved} />
      ) : state.kind === "notJoined" ? (
        <NotJoined answer={state.answer} />
      ) : state.kind === "done" ? (
        // The reset began while connecting an app (an MCP client's sign-in): the button goes back to that consent.
        <AuthMessage
          icon={<Check />}
          title="Password changed"
          actions={<Button size="lg" className="w-full" onClick={() => location.assign(state.next)}>Finish connecting your app</Button>}
        >
          <p>{SESSIONS_ENDED}</p>
        </AuthMessage>
      ) : (
        <CheckProblem error={state.error} wait={wait.left} onRetry={() => setAttempt(value => value + 1)} />
      )}
    </AuthLayout>
  );
}

function NewPasswordForm({ token, email, onLink, onDone, onNotJoined }: {
  token: string;
  email: string;
  onLink: (status: ResetLinkStatus) => void;
  onDone: (next: string) => void;
  onNotJoined: (answer: ResetAnswer) => void;
}) {
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [error, setError] = useState<string>();
  const [limited, setLimited] = useState(false);
  const [busy, setBusy] = useState(false);
  const wait = useCountdown();
  const field = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const wrong = passwordProblem(password);
    setProblem(wrong);
    setError(undefined);
    setLimited(false);
    if (wrong) {
      field.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const asked = nextParam();
      const result = await api<ResetAnswer>("/console/auth/password/reset", {
        method: "POST",
        body: { token, password, ...(asked ? { next: asked } : {}) },
      });
      if (result.signedIn === false) {
        onNotJoined(result);
        return;
      }
      const next = safeNext(result.next);
      if (staysInConsole(next)) {
        rememberPasswordChanged();
        location.assign(next);
        return;
      }
      onDone(next);
    } catch (caught) {
      const link = linkStatusOf(caught);
      if (link) {
        onLink(link);
        return;
      }
      const status = caught instanceof ApiError ? caught.status : 0;
      if (status === 400) {
        setProblem(caught instanceof ApiError && /character/i.test(caught.message) ? caught.message : `Use ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`);
        field.current?.focus();
      } else if (status === 429) {
        // Not a failure of theirs: say so plainly, and the button counts the wait down.
        setLimited(true);
        wait.start(retryAfterOf(caught) ?? 60);
      } else {
        setError("Something went wrong on our side. Try again.");
      }
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-2 text-center">
        <h1 className="text-xl/7 font-semibold tracking-tight text-balance">Choose a new password</h1>
        <p className="text-muted-foreground text-sm/5 text-pretty">For <Address>{email}</Address></p>
      </div>
      <form onSubmit={submit} noValidate className="grid gap-4">
        <ErrorAlert error={error} title="Password not saved" className="mb-0" />
        {limited && (
          <Alert role="status">
            <Hourglass />
            <AlertTitle>Too many tries</AlertTitle>
            <AlertDescription>Your new password isn't saved yet. Your link still works once the wait is over.</AlertDescription>
          </Alert>
        )}
        {/* Password managers save the new password under this address. */}
        <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
        <div className="grid gap-1.5">
          <Label htmlFor="new-password">New password</Label>
          <PasswordInput
            ref={field}
            id="new-password"
            name="new-password"
            autoComplete="new-password"
            autoFocus
            value={password}
            aria-invalid={problem ? true : undefined}
            aria-describedby="new-password-help"
            onChange={event => {
              setPassword(event.target.value);
              if (problem && !passwordProblem(event.target.value)) setProblem(undefined);
            }}
          />
          {problem
            ? <p id="new-password-help" role="alert" className="text-destructive text-xs/4">{problem}</p>
            : <p id="new-password-help" className="text-muted-foreground text-xs/4">At least {MIN_PASSWORD} characters.</p>}
        </div>
        {/* Waiting out a limit reads like Try again elsewhere: outlined, counting down. */}
        <Button size="lg" type="submit" variant={wait.left > 0 ? "outline" : "default"} className="w-full" disabled={busy || wait.left > 0}>
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
          {countdownLabel("Save new password", wait.left)}
        </Button>
      </form>
      <p className="text-muted-foreground text-center text-sm">{backToSignIn}</p>
    </div>
  );
}

/**
 * The password is saved and the address proven, but the team invite this signup came with couldn't be accepted yet,
 * so nobody is signed in: the team is full, the account is in as many teams as it can be, or the team service was
 * updating. The invite still waits; signing in with the new password joins once it can.
 */
function NotJoined({ answer }: { answer: ResetAnswer }) {
  const team = shortName(answer.invite?.teamName) || "the team";
  const inviter = shortName(answer.invite?.inviterName, INVITER_NAME_MAX);
  const signIn = (variant: "default" | "outline" = "default") => (
    <Button size="lg" variant={variant} className="w-full" onClick={() => navigate("sign-in")}>Sign in</Button>
  );
  if (answer.inviteError === "team_full") {
    return (
      <AuthMessage icon={<Check />} title="Password changed" actions={signIn("outline")}>
        <p>
          Your new password is saved, but {team} is full right now, so you aren't in it yet. Ask{" "}
          {inviter ? <>{inviter}, who invited you,</> : "the person who invited you"} to make room, then sign in to join.
        </p>
      </AuthMessage>
    );
  }
  if (answer.inviteError === "team_membership_limit") {
    return (
      <AuthMessage icon={<Check />} title="Password changed" actions={signIn()}>
        <p>
          Your new password is saved, but an account can be in 50 teams at most, so you aren't in {team} yet. To join,
          sign in, leave a team you no longer need, and open the invite again.
        </p>
      </AuthMessage>
    );
  }
  return (
    <AuthMessage icon={<Check />} title="Password changed" actions={signIn()}>
      <p>
        Your new password is saved, but adding you to {team} didn't finish on our side. Sign in with your new password to
        finish joining. If that doesn't work, wait a minute and try again.
      </p>
    </AuthMessage>
  );
}

/** Ask for a new link: the address fills in when this page knew it. */
function sendNewLink(email?: string) {
  if (email) carryEmail(email);
  navigate(`forgot-password${location.search}`);
}
const backToSignIn = <TextLink onClick={() => navigate(`sign-in${location.search}`)}>Back to sign in</TextLink>;

function LinkProblem({ status, email, unsaved }: { status: ResetLinkStatus; email?: string; unsaved?: boolean }) {
  const newLink = (label = "Send a new link") => (
    <Button size="lg" className="w-full" onClick={() => sendNewLink(email)}>{label}</Button>
  );
  // Found out on Save: the password they just typed wasn't kept, and that comes first.
  const notSaved = unsaved && <p>Your new password wasn't saved.</p>;
  if (status === "expired") {
    return (
      <AuthMessage icon={<Clock />} title="This link has expired" actions={newLink()} footer={backToSignIn}>
        {notSaved}
        <p>Reset links work for 30 minutes. Send yourself a new one{unsaved ? " to try again" : ""}.</p>
      </AuthMessage>
    );
  }
  if (status === "used") {
    return (
      <AuthMessage
        icon={<KeyRound />}
        title="This link was already used"
        actions={<Button size="lg" className="w-full" onClick={() => navigate(`sign-in${location.search}`)}>Sign in</Button>}
        footer={<>Didn't change it? <TextLink onClick={() => sendNewLink(email)}>Reset it again</TextLink></>}
      >
        {unsaved
          ? <p>Your new password wasn't saved: the link was used to change your password after you opened this page.</p>
          : <p>Your password was changed with it. Sign in with the new password.</p>}
      </AuthMessage>
    );
  }
  if (status === "replaced") {
    // The newest email is the way on; the page can't open it, so its one action is a new link (they can't sign in).
    return (
      <AuthMessage icon={<Mails />} title="There's a newer link" actions={newLink()} footer={backToSignIn}>
        {notSaved}
        <p>You asked for another reset email after this one, so this link no longer works. Use the newest email, or send a new link.</p>
      </AuthMessage>
    );
  }
  return (
    <AuthMessage icon={<Link2Off />} title="This link doesn't work" actions={newLink()} footer={backToSignIn}>
      {notSaved}
      <p>Part of it may be missing. Open it straight from the email, or send yourself a new one.</p>
    </AuthMessage>
  );
}
