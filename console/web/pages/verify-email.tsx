import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Ban, CircleAlert, Clock, Hourglass, Link2Off, Loader2, Mail, MailCheck, Mails, MailX, UsersRound } from "lucide-react";
import { Address, AuthMessage, HelpNote, MoreHelp, RetryButton, TextLink } from "@/components/auth-message";
import { AuthLayout } from "@/components/auth-layout";
import { ErrorAlert } from "@/components/common";
import { PasswordInput } from "@/components/password-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ResendVerificationLink, useSendVerification, type SendState } from "@/components/verify-email";
import { api, ApiError, useApi, type Me } from "@/lib/api";
import {
  carryEmail, countdownLabel, INVITER_NAME_MAX, MAX_PASSWORD, RESEND_COOLDOWN_SECONDS, retryAfterOf, safeNext, shortName,
  staysInConsole, useCountdown, type InviteError, type VerifyAnswer,
} from "@/lib/account-email";
import { navigate } from "@/lib/router";

/**
 * `/console/verify-email/<token>`, from the verification email. It posts the token once on load (a GET never spends
 * it, so link scanners can't), then says what happened, signed in or not. Works without a session.
 *
 * A password signup through a team invite has no session until this link: verifying joins the team and signs them in
 * (`joined`), or says why the invite didn't go through (`inviteError`). Opened in a browser that didn't sign up and
 * isn't signed in to the account, any password signup's link alone does nothing (`sign_in_required`): the account's
 * password verifies (and joins), and "Forgot password?" is the way on for an owner whose address someone else signed
 * up with. Signed out with an expired or replaced link, a new one goes to the link's address, behind the Turnstile
 * check.
 */

/**
 * One post per token per page load: React's development double-run and a re-render never verify twice. "Try again",
 * after the team service was updating, asks afresh.
 */
const verifying = new Map<string, Promise<VerifyAnswer>>();
function verifyOnce(token: string, fresh = false): Promise<VerifyAnswer> {
  if (fresh) verifying.delete(token);
  let pending = verifying.get(token);
  if (!pending) {
    pending = api<VerifyAnswer>("/console/auth/email/verify", { method: "POST", body: { token } });
    verifying.set(token, pending);
    // A failure can be tried again; an answer is final.
    pending.catch(() => verifying.delete(token));
  }
  return pending;
}

type State =
  | { kind: "verifying" }
  | { kind: "answer"; answer: VerifyAnswer }
  | { kind: "error"; error: unknown };

export function VerifyEmailPage({ token }: { token: string }) {
  const [state, setState] = useState<State>({ kind: "verifying" });
  const [attempt, setAttempt] = useState(0);
  // Set by "Try again" after an answer: the next attempt asks the server again instead of reusing that answer.
  const fresh = useRef(false);
  const wait = useCountdown();
  useEffect(() => {
    document.title = "Verify email · camelRun";
  }, []);
  useEffect(() => {
    let live = true;
    setState({ kind: "verifying" });
    verifyOnce(token, fresh.current).then(
      answer => live && setState({ kind: "answer", answer }),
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
      {state.kind === "verifying" ? (
        <AuthMessage icon={<Loader2 className="animate-spin" />} title="Verifying your email…" focus={false} />
      ) : state.kind === "error" ? (
        <VerifyError error={state.error} wait={wait.left} onRetry={() => setAttempt(value => value + 1)} />
      ) : (
        <VerifyResult
          token={token}
          answer={state.answer}
          onAnswer={answer => setState({ kind: "answer", answer })}
          onRetry={() => {
            fresh.current = true;
            setAttempt(value => value + 1);
          }}
        />
      )}
    </AuthLayout>
  );
}

function VerifyError({ error, wait, onRetry }: { error: unknown; wait: number; onRetry: () => void }) {
  const status = error instanceof ApiError ? error.status : 0;
  const limited = status === 429;
  return (
    <AuthMessage
      icon={limited ? <Hourglass /> : <CircleAlert />}
      title={limited ? "Too many tries" : "Something went wrong"}
      actions={<RetryButton wait={wait} onRetry={onRetry} />}
      footer={<TextLink onClick={() => navigate("")}>Go to the console</TextLink>}
    >
      <p>
        {limited
          ? "Your link still works once the wait is over."
          : status === 503 ? "Email verification isn't available right now." : "We couldn't verify your email."}
      </p>
    </AuthMessage>
  );
}

const goToConsole = (variant: "default" | "outline" = "default") => (
  <Button size="lg" variant={variant} className="w-full" onClick={() => navigate("")}>Go to the console</Button>
);
const signIn = (variant: "default" | "outline" = "default", email?: string) => (
  <Button size="lg" variant={variant} className="w-full" onClick={() => { if (email) carryEmail(email); navigate("sign-in"); }}>Sign in</Button>
);
const signInLink = <TextLink onClick={() => navigate("sign-in")}>Sign in</TextLink>;

/** Sign out of this browser's account and open sign-in, with the link's address filled in when we know it. */
async function switchAccount(email?: string) {
  await api("/console/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
  if (email) carryEmail(email);
  navigate("sign-in");
}

function VerifyResult({ token, answer, onAnswer, onRetry }: {
  token: string;
  answer: VerifyAnswer;
  /** The password step's answer, which takes this one's place. */
  onAnswer: (answer: VerifyAnswer) => void;
  /** Post the link again (the team service was updating). */
  onRetry: () => void;
}) {
  const { status, signedIn, sameAccount } = answer;
  const send = useSendVerification();
  // Signed out, a new link went to the link's address (it can't say whether one was needed; this page knows it was).
  const [sentByAddress, setSentByAddress] = useState(false);
  // Signed in as someone else: only the link's own account can get a new link, so name who is signed in.
  const elsewhere = signedIn && !sameAccount;
  const me = useApi<Me>(elsewhere && !answer.joined ? "/v2/me" : undefined);
  const current = me.data?.email ?? me.data?.login;
  const signedInAs = elsewhere && (
    <p>You're signed in as {current ? <Address trail=".">{current}</Address> : "a different account."}</p>
  );
  const address = (trail = "") => (answer.email ? <Address trail={trail}>{answer.email}</Address> : undefined);
  // Signed out with the link's address: a new link goes there, no sign-in needed (an invite signup can't sign in yet).
  const byAddress = !signedIn ? answer.email : undefined;
  // A signup through a team invite, when the server names it: a new link still joins, and sign-in is no way on yet.
  const team = shortName(answer.invite?.teamName);
  const invited = !!answer.invite;

  if (status === "sign_in_required") {
    return <SignInToVerify token={token} email={answer.email} invited={invited} teamName={answer.invite?.teamName} onAnswer={onAnswer} />;
  }
  // After the password step (or "Try again") the address may have been verified on an earlier try.
  const done = status === "verified" || status === "already_verified";
  if (done && answer.joined) return <Joined answer={answer} />;
  if (done && answer.inviteError) {
    return (
      <InviteProblem
        error={answer.inviteError}
        team={team}
        inviter={shortName(answer.invite?.inviterName, INVITER_NAME_MAX)}
        signedIn={signedIn}
        signedInAs={signedInAs}
        onRetry={onRetry}
      />
    );
  }

  if (send.state.kind === "sent") {
    return (
      <AuthMessage icon={<Mail />} title="Check your email" actions={goToConsole()}>
        <p>We sent a new link to {send.state.email ? <Address trail=".">{send.state.email}</Address> : "your email."} {WORKS_A_DAY}</p>
      </AuthMessage>
    );
  }
  if (sentByAddress && byAddress) return <CheckEmail email={byAddress} invited={invited} />;

  if (status === "verified" || status === "already_verified" || send.state.kind === "verified") {
    const fresh = status === "verified";
    return (
      <AuthMessage
        icon={<MailCheck />}
        title={fresh ? "Email verified" : "Already verified"}
        actions={signedIn ? goToConsole() : signIn("default", answer.email)}
        footer={elsewhere && <TextLink onClick={() => void switchAccount(answer.email)}>Switch account</TextLink>}
      >
        <p>
          {fresh
            ? <>Thanks for confirming {address(".") ?? "your email."}</>
            : <>{address() ?? "Your email"} is verified. You're all set.</>}
        </p>
        {signedInAs}
      </AuthMessage>
    );
  }

  // A new link, signed in as the account the link was for (the resend needs its session).
  const resend = (
    <>
      <Button size="lg" className="w-full" disabled={send.state.kind === "sending" || send.wait > 0} onClick={() => void send.send()}>
        {send.state.kind === "sending" && <Loader2 data-icon="inline-start" className="animate-spin" />}
        {countdownLabel("Send a new link", send.wait)}
      </Button>
      <SendProblem state={send.state} />
    </>
  );
  const consoleLink = <TextLink onClick={() => navigate("")}>Go to the console</TextLink>;
  // Signed out: sign in as the quiet way on, except for an invite signup, which can't sign in until it verifies.
  const signedOutFooter = byAddress && !invited ? signInLink : undefined;

  if (status === "expired") {
    return (
      <AuthMessage
        icon={<Clock />}
        title="This link has expired"
        actions={sameAccount
          ? resend
          : elsewhere
            ? <Button size="lg" className="w-full" onClick={() => void switchAccount(answer.email)}>Switch account</Button>
            : byAddress
              ? <ResendVerificationLink email={byAddress} onSent={() => setSentByAddress(true)} />
              : signIn()}
        footer={signedIn ? consoleLink : signedOutFooter}
      >
        <p>
          Verification links work for 24 hours.{" "}
          {sameAccount || byAddress
            ? <>Send a new one to {address(".")}</>
            : elsewhere
              ? <>To get a new one, sign in as {address(".") ?? "the account you're verifying."}</>
              : "Sign in to send yourself a new one."}
          {byAddress && team && <> The new link also adds you to {stop(team)}</>}
        </p>
        {signedInAs}
      </AuthMessage>
    );
  }

  if (status === "replaced") {
    return (
      <AuthMessage
        icon={<Mails />}
        title="There's a newer link"
        actions={signedIn
          ? goToConsole()
          : byAddress
            ? (
              <MoreHelp label="Can't find it?">
                <HelpNote>Check your spam folder for it, or send a new link to <Address trail=".">{byAddress}</Address></HelpNote>
                <ResendVerificationLink email={byAddress} variant="outline" size="default" onSent={() => setSentByAddress(true)} />
              </MoreHelp>
            )
            : signIn()}
        footer={sameAccount ? <ResendFooter send={send} /> : signedOutFooter}
      >
        <p>
          We sent you a newer verification email, so this link no longer works.{" "}
          {byAddress && team ? <>Use the link in the newest email to join {stop(team)}</> : "Use the link in the newest email."}
        </p>
        {signedInAs}
      </AuthMessage>
    );
  }

  return (
    <AuthMessage icon={<Link2Off />} title="This link doesn't work" actions={signedIn ? goToConsole() : signIn()}>
      <p>
        Part of it may be missing. Open it straight from the email, or {signedIn ? "send a new one from Settings › Account." : "sign in to send a new one."}
      </p>
      {signedInAs}
    </AuthMessage>
  );
}

/** A name that ends a sentence: its full stop, unless it was cut ("Northwind Labs Platform…" takes none). */
const stop = (name: string) => (name.endsWith("…") ? name : `${name}.`);

/** A short team name in a headline stays on one line ("Northwind Labs", never "Northwind / Labs"); a long one wraps. */
const together = (name: string) => (name.length <= 24 ? name.replace(/ /g, " ") : name);

/** After a new link went out: kept on one line, so "24 hours." never sits alone. */
const WORKS_A_DAY = <span className="whitespace-nowrap">It works for 24 hours.</span>;

/**
 * Verified through a team invite, and in the team: the answer signed them in. One button opens `next`
 * (`/console/?joined=<teamId>`), where the console says welcome, so this page doesn't; a full load, since the session
 * is new. Not automatic: the confirmation stays until they're ready.
 */
function Joined({ answer }: { answer: VerifyAnswer }) {
  const joined = answer.joined!;
  const next = safeNext(answer.next ?? `/console/?joined=${encodeURIComponent(joined.teamId)}`);
  const [going, setGoing] = useState(false);
  const team = together(shortName(joined.teamName)) || "the team";
  if (!answer.signedIn) {
    // The session should come with the answer; if it didn't, signing in lands in the team.
    return (
      <AuthMessage icon={<UsersRound />} title={`You've joined ${team}`} actions={signIn()}>
        <p>Your email is verified. Sign in to get started.</p>
      </AuthMessage>
    );
  }
  return (
    <AuthMessage
      icon={<UsersRound />}
      title={`You've joined ${team}`}
      actions={
        <Button
          size="lg"
          className="w-full"
          disabled={going}
          onClick={() => {
            setGoing(true);
            location.assign(next);
          }}
        >
          {going && <Loader2 data-icon="inline-start" className="animate-spin" />}
          {staysInConsole(next) ? "Go to the console" : "Continue"}
        </Button>
      }
    >
      <p>Your email is verified, and you're signed in.</p>
    </AuthMessage>
  );
}

/**
 * A password signup's link, opened in a browser that didn't sign up and isn't signed in to the account: the link alone
 * neither verifies nor joins, because whoever signed up chose the password, and that may not be the owner of the
 * address. The account's password finishes it here (and joins, through an invite); an owner who never chose one
 * (someone else signed up with their address) resets it instead, which proves the address and replaces the password.
 * Like the reset form: a heading, the address, one field.
 */
function SignInToVerify({ token, email, invited, teamName, onAnswer }: {
  token: string;
  email?: string;
  /** A signup through a team invite: the password also joins the team. */
  invited: boolean;
  teamName?: string | null;
  onAnswer: (answer: VerifyAnswer) => void;
}) {
  // Cut shorter in the heading, so it stays within two lines on a phone.
  const heading = shortName(teamName, 36);
  const team = shortName(teamName);
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [error, setError] = useState<string>();
  const [limited, setLimited] = useState(false);
  const [busy, setBusy] = useState(false);
  const wait = useCountdown();
  const field = useRef<HTMLInputElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus({ preventScroll: true });
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(undefined);
    setLimited(false);
    if (!password) {
      setProblem("Enter your password.");
      field.current?.focus();
      return;
    }
    if (password.length > MAX_PASSWORD) {
      setProblem("That password isn't right.");
      field.current?.focus();
      return;
    }
    setProblem(undefined);
    setBusy(true);
    try {
      onAnswer(await api<VerifyAnswer>("/console/auth/email/verify", { method: "POST", body: { token, password } }));
    } catch (caught) {
      const status = caught instanceof ApiError ? caught.status : 0;
      if (status === 401) {
        setProblem("That password isn't right.");
        setPassword("");
        field.current?.focus();
      } else if (status === 429) {
        // Not a failure of theirs: said plainly, and the button counts the wait down.
        setLimited(true);
        wait.start(retryAfterOf(caught) ?? 60);
      } else {
        setError("Something went wrong on our side. Try again.");
      }
      setBusy(false);
    }
  }

  const forgot = () => {
    if (email) carryEmail(email);
    navigate("forgot-password");
  };
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-2 text-center">
        <div aria-hidden="true" className="bg-card text-foreground mb-2 flex size-10 items-center justify-center border [&_svg]:size-5">
          {invited ? <UsersRound /> : <Mail />}
        </div>
        <h1 ref={title} tabIndex={-1} className="text-xl/7 font-semibold tracking-tight text-balance [overflow-wrap:anywhere] outline-none">
          {invited ? `Sign in to join ${together(heading || "your team")}` : "Verify your email"}
        </h1>
        {email && <p className="text-muted-foreground text-sm/5 text-pretty">For <Address>{email}</Address></p>}
        <p className="text-muted-foreground text-sm/5 text-pretty">
          {invited
            ? "You opened this link in a different browser from the one you signed up in, so enter your password to confirm it's you."
            : "You opened this link in a browser that isn't signed in to this account, so enter your password to confirm it's you."}
        </p>
      </div>
      <form onSubmit={submit} noValidate className="grid gap-4">
        <ErrorAlert error={error} title={invited ? "Not signed in" : "Not verified"} className="mb-0" />
        {limited && (
          <Alert role="status">
            <Hourglass />
            <AlertTitle>Too many tries</AlertTitle>
            <AlertDescription>Your link still works once the wait is over.</AlertDescription>
          </Alert>
        )}
        {/* Password managers fill the password saved for this address. */}
        {email && <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />}
        <div className="grid gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="join-password">Password</Label>
            <button
              type="button"
              onClick={forgot}
              className="text-muted-foreground hover:text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring cursor-pointer text-[13px]/5 underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Forgot password?
            </button>
          </div>
          <PasswordInput
            ref={field}
            id="join-password"
            name="password"
            autoComplete="current-password"
            value={password}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? "join-password-problem" : undefined}
            onChange={event => {
              setPassword(event.target.value);
              if (problem) setProblem(undefined);
            }}
          />
          {problem && <p id="join-password-problem" role="alert" className="text-destructive text-xs/4">{problem}</p>}
        </div>
        <Button size="lg" type="submit" variant={wait.left > 0 ? "outline" : "default"} className="w-full" disabled={busy || wait.left > 0}>
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
          {countdownLabel(invited ? "Sign in and join" : "Verify email", wait.left)}
        </Button>
      </form>
      <p className="text-muted-foreground text-center text-sm/5 text-pretty">
        {invited
          ? <>Never chose a password? Use Forgot password to set one. You'll still join {stop(team || "the team")}</>
          : "Never chose a password? Use Forgot password to set one. That verifies your email too."}
      </p>
    </div>
  );
}

/** Why an ended invite didn't go through, said the same way for each: "Your invite (to Northwind Labs) expired". */
const INVITE_PROBLEMS: Partial<Record<InviteError, { icon: ReactNode; ending: string }>> = {
  expired: { icon: <Clock />, ending: "expired" },
  revoked: { icon: <Ban />, ending: "was cancelled" },
  accepted: { icon: <Link2Off />, ending: "was already accepted" },
  not_found: { icon: <MailX />, ending: "no longer works" },
};
const OTHER_INVITE_PROBLEM = { icon: <CircleAlert />, ending: "didn't go through" };

/**
 * Verified through a team invite that didn't go through: the email is confirmed, but there's no team yet.
 * - The invite ended: the way on is a new invite from whoever sent it (named when the server says), then signing in
 *   from it; never signing up again. Signing in now is the quiet alternative. An invite already used may mean they're
 *   in: there, signing in comes first.
 * - The team is full, or the account is in as many teams as it can be: the invite still waits. Once there's room,
 *   signing in joins.
 * - The team service was updating (`unavailable`): the invite still waits, and the link tries again.
 */
function InviteProblem({ error, team, inviter, signedIn, signedInAs, onRetry }: {
  error: string;
  team: string;
  inviter: string;
  signedIn: boolean;
  signedInAs: ReactNode;
  onRetry: () => void;
}) {
  const who = inviter || "the person who invited you";
  const theTeam = team || "the team";
  if (error === "unavailable") {
    return (
      <AuthMessage
        icon={<CircleAlert />}
        title={`We couldn't add you to ${together(theTeam)} yet`}
        actions={<Button size="lg" className="w-full" onClick={onRetry}>Try again</Button>}
      >
        <p>Your email is verified, but adding you to {theTeam} didn't finish on our side. It usually works on the next try.</p>
        {signedInAs}
      </AuthMessage>
    );
  }
  if (error === "team_full" || error === "team_membership_limit") {
    const full = error === "team_full";
    return (
      <AuthMessage
        icon={<UsersRound />}
        title={full ? `${together(team || "The team")} is full` : "You're in too many teams"}
        actions={signedIn ? goToConsole(full ? "outline" : "default") : signIn(full ? "outline" : "default")}
      >
        <p>
          {full
            ? <>Your email is verified, but {theTeam} can't take more people right now. Ask {inviter ? <>{inviter}, who invited you,</> : who} to make room, then sign in to join.</>
            : <>Your email is verified, but an account can be in 50 teams at most. To join {theTeam}, sign in, leave a team you no longer need, and open the invite again.</>}
        </p>
        {signedInAs}
      </AuthMessage>
    );
  }
  const problem = INVITE_PROBLEMS[error as InviteError] ?? OTHER_INVITE_PROBLEM;
  const title = `Your invite${team ? ` to ${together(team)}` : ""} ${problem.ending}`;
  if (error === "accepted") {
    // Only a verified owner of the invited address can accept, so this was them (another sign-in), not a stranger.
    return (
      <AuthMessage icon={problem.icon} title={title} actions={signedIn ? goToConsole() : signIn()}>
        <p>
          Your email is verified. Only this email address can accept the invite, so you may already be in the team. Sign
          in to check, or ask {who} for a new invite.
        </p>
        {signedInAs}
      </AuthMessage>
    );
  }
  const ask = error === "revoked" ? <>If you still need to join, ask {who} for a new invite.</> : <>Ask {who} for a new invite.</>;
  return (
    <AuthMessage
      icon={problem.icon}
      title={title}
      // Signing in now doesn't stand in the way: the new invite still joins from a signed-in account.
      footer={signedIn ? <TextLink onClick={() => navigate("")}>Go to the console</TextLink> : <>Or <TextLink onClick={() => navigate("sign-in")}>sign in</TextLink> now. You can still join the team later.</>}
    >
      <p>Your email is verified. {ask} When it arrives, open it and sign in. You won't need to sign up again.</p>
      {signedInAs}
    </AuthMessage>
  );
}

/**
 * Signed out, after a new link went to the link's address: where it went, and "Didn't get it?" with Send again, which
 * waits out the one-a-minute limit first.
 */
function CheckEmail({ email, invited }: { email: string; invited: boolean }) {
  return (
    <AuthMessage
      icon={<Mail />}
      title="Check your email"
      actions={
        <MoreHelp label="Didn't get it?">
          <HelpNote>It can take a minute to arrive. Check your spam folder too.</HelpNote>
          <ResendVerificationLink email={email} label="Send again" variant="outline" size="default" waitFirst={RESEND_COOLDOWN_SECONDS} />
        </MoreHelp>
      }
      footer={invited ? undefined : signInLink}
    >
      <p>We sent a new link to <Address trail=".">{email}</Address> {WORKS_A_DAY}</p>
    </AuthMessage>
  );
}

/** "Can't find it? Send a new link", for a link a newer email replaced. */
function ResendFooter({ send }: { send: ReturnType<typeof useSendVerification> }) {
  const busy = send.state.kind === "sending" || send.wait > 0;
  return (
    <div className="grid gap-2">
      <p>
        Can't find it?{" "}
        <TextLink disabled={busy} onClick={() => void send.send()}>{countdownLabel("Send a new link", send.wait)}</TextLink>
      </p>
      <SendProblem state={send.state} />
    </div>
  );
}

/** Why a new link didn't go out, under the button that asked. (A rate limit's wait shows on the button itself.) */
function SendProblem({ state }: { state: SendState }): ReactNode {
  const words = state.kind === "failed"
    ? state.unavailable ? "Email can't be sent right now. Try again later." : "The link didn't send. Try again."
    : undefined;
  if (!words) return null;
  return <p role="alert" className="text-muted-foreground text-center text-[13px]/5 text-pretty">{words}</p>;
}
