import { useEffect, useState, type ReactNode } from "react";
import { Ban, CircleAlert, Clock, Hourglass, Link2Off, Loader2, Mail, MailCheck, Mails, MailX, UsersRound } from "lucide-react";
import { Address, AuthMessage, HelpNote, MoreHelp, RetryButton, TextLink } from "@/components/auth-message";
import { AuthLayout } from "@/components/auth-layout";
import { Button } from "@/components/ui/button";
import { ResendVerificationLink, useSendVerification, type SendState } from "@/components/verify-email";
import { api, ApiError, useApi, type Me } from "@/lib/api";
import {
  carryEmail, countdownLabel, INVITER_NAME_MAX, RESEND_COOLDOWN_SECONDS, retryAfterOf, safeNext, shortName, staysInConsole,
  useCountdown, type InviteError, type VerifyAnswer,
} from "@/lib/account-email";
import { navigate } from "@/lib/router";

/**
 * `/console/verify-email/<token>`, from the verification email. It posts the token once on load (a GET never spends
 * it, so link scanners can't), then says what happened, signed in or not. Works without a session.
 *
 * A password signup through a team invite has no session until this link: verifying joins the team and signs them in
 * (`joined`), or says the invite no longer works (`inviteError`). Signed out with an expired or replaced link, a new
 * one goes to the link's address, behind the Turnstile check.
 */

/** One post per token per page load: React's development double-run and a re-render never verify twice. */
const verifying = new Map<string, Promise<VerifyAnswer>>();
function verifyOnce(token: string): Promise<VerifyAnswer> {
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
  const wait = useCountdown();
  useEffect(() => {
    document.title = "Verify email · camelRun";
  }, []);
  useEffect(() => {
    let live = true;
    setState({ kind: "verifying" });
    verifyOnce(token).then(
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
        <VerifyResult answer={state.answer} />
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
const signIn = (variant: "default" | "outline" = "default") => (
  <Button size="lg" variant={variant} className="w-full" onClick={() => navigate("sign-in")}>Sign in</Button>
);
const signInLink = <TextLink onClick={() => navigate("sign-in")}>Sign in</TextLink>;

/** Sign out of this browser's account and open sign-in, with the link's address filled in when we know it. */
async function switchAccount(email?: string) {
  await api("/console/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
  if (email) carryEmail(email);
  navigate("sign-in");
}

function VerifyResult({ answer }: { answer: VerifyAnswer }) {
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

  if (status === "verified" && answer.joined) return <Joined answer={answer} />;
  if (status === "verified" && answer.inviteError) {
    return (
      <InviteProblem
        error={answer.inviteError}
        team={team}
        inviter={shortName(answer.invite?.inviterName, INVITER_NAME_MAX)}
        signedIn={signedIn}
        signedInAs={signedInAs}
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
        actions={signedIn ? goToConsole() : signIn()}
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

/** Why the invite didn't go through, said the same way for each: "Your invite (to Northwind Labs) expired". */
const INVITE_PROBLEMS: Record<InviteError, { icon: ReactNode; ending: string }> = {
  expired: { icon: <Clock />, ending: "expired" },
  revoked: { icon: <Ban />, ending: "was cancelled" },
  accepted: { icon: <Link2Off />, ending: "was already accepted" },
  not_found: { icon: <MailX />, ending: "no longer works" },
};
const OTHER_INVITE_PROBLEM = { icon: <CircleAlert />, ending: "didn't go through" };

/**
 * Verified through a team invite that no longer works: the email is confirmed, but there's no team yet. The way on is
 * a new invite from whoever sent it (named when the server says), then signing in from it; never signing up again.
 * Signing in now is the quiet alternative. An invite already used may mean they're in: there, signing in comes first.
 */
function InviteProblem({ error, team, inviter, signedIn, signedInAs }: {
  error: string;
  team: string;
  inviter: string;
  signedIn: boolean;
  signedInAs: ReactNode;
}) {
  const problem = INVITE_PROBLEMS[error as InviteError] ?? OTHER_INVITE_PROBLEM;
  const title = `Your invite${team ? ` to ${together(team)}` : ""} ${problem.ending}`;
  const who = inviter || "the person who invited you";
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
