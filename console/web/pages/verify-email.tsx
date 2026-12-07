import { useEffect, useState, type ReactNode } from "react";
import { CircleAlert, Clock, Hourglass, Link2Off, Loader2, Mail, MailCheck, Mails } from "lucide-react";
import { Address, AuthMessage, RetryButton, TextLink } from "@/components/auth-message";
import { AuthLayout } from "@/components/auth-layout";
import { Button } from "@/components/ui/button";
import { useSendVerification, type SendState } from "@/components/verify-email";
import { api, ApiError, useApi, type Me } from "@/lib/api";
import { carryEmail, countdownLabel, retryAfterOf, useCountdown, type VerifyAnswer } from "@/lib/account-email";
import { navigate } from "@/lib/router";

/**
 * `/console/verify-email/<token>`, from the verification email. It posts the token once on load (a GET never spends
 * it, so link scanners can't), then says what happened, signed in or not. Works without a session.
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

const goToConsole = () => (
  <Button size="lg" className="w-full" onClick={() => navigate("")}>Go to the console</Button>
);
const signIn = () => (
  <Button size="lg" className="w-full" onClick={() => navigate("sign-in")}>Sign in</Button>
);

/** Sign out of this browser's account and open sign-in, with the link's address filled in when we know it. */
async function switchAccount(email?: string) {
  await api("/console/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
  if (email) carryEmail(email);
  navigate("sign-in");
}

function VerifyResult({ answer }: { answer: VerifyAnswer }) {
  const { status, signedIn, sameAccount } = answer;
  const send = useSendVerification();
  // Signed in as someone else: only the link's own account can get a new link, so name who is signed in.
  const elsewhere = signedIn && !sameAccount;
  const me = useApi<Me>(elsewhere ? "/v2/me" : undefined);
  const current = me.data?.email ?? me.data?.login;
  const signedInAs = elsewhere && (
    <p>You're signed in as {current ? <Address trail=".">{current}</Address> : "a different account."}</p>
  );
  const address = (trail = "") => (answer.email ? <Address trail={trail}>{answer.email}</Address> : undefined);

  if (send.state.kind === "sent") {
    return (
      <AuthMessage icon={<Mail />} title="Check your email" actions={goToConsole()}>
        <p>We sent a new link to {send.state.email ? <Address trail=".">{send.state.email}</Address> : "your email."} It works for 24 hours.</p>
      </AuthMessage>
    );
  }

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

  // A new link: only the signed-in account the link was for can ask (the resend needs its session).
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

  if (status === "expired") {
    return (
      <AuthMessage
        icon={<Clock />}
        title="This link has expired"
        actions={sameAccount
          ? resend
          : elsewhere
            ? <Button size="lg" className="w-full" onClick={() => void switchAccount(answer.email)}>Switch account</Button>
            : signIn()}
        footer={signedIn ? consoleLink : undefined}
      >
        <p>
          Verification links work for 24 hours.{" "}
          {sameAccount
            ? <>Send a new one to {address(".") ?? "your email."}</>
            : elsewhere
              ? <>To get a new one, sign in as {address(".") ?? "the account you're verifying."}</>
              : "Sign in to send yourself a new one."}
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
        actions={signedIn ? goToConsole() : signIn()}
        footer={sameAccount ? <ResendFooter send={send} /> : undefined}
      >
        <p>You asked for another verification email after this one, so this link no longer works. Use the link in the newest email.</p>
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
  return <p role="alert" className="text-muted-foreground text-center text-[13px]/5">{words}</p>;
}
