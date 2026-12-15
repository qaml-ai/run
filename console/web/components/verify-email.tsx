import { useEffect, useRef, useState, type ReactNode } from "react";
import { BadgeCheck, Check, KeyRound, Loader2, Mail } from "lucide-react";
import { Address } from "@/components/auth-message";
import { Turnstile } from "@/components/turnstile";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { InfoTip } from "@/components/info-tip";
import { api, ApiError, isUpdating, useApi, type Me } from "@/lib/api";
import {
  countdownLabel, RESEND_COOLDOWN_SECONDS, resendWaitFrom, retryAfterOf, takePasswordChanged, useCountdown, verifyLinkOut,
  type EmailStatus,
} from "@/lib/account-email";

/**
 * Email verification inside the console, for password accounts (Google and GitHub already prove the address): a quiet
 * notice at the top of the page column with "Resend link", which can be put away, and the status on Settings ›
 * Account. Nothing waits on it.
 */

/** `GET /console/auth/email`, asked only for a password sign-in (and only while something shows it). */
export function useEmailStatus(me: Me, enabled = true) {
  return useApi<EmailStatus>(enabled && me.signIn === "password" ? "/console/auth/email" : undefined);
}

export type SendState =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent"; email: string }
  /** 429: wait `seconds` (when the server said). */
  | { kind: "limited"; seconds?: number }
  /** 409: it was verified meanwhile (another tab, the link). */
  | { kind: "verified" }
  /** 503: email can't be sent right now; otherwise something else failed. */
  | { kind: "failed"; unavailable: boolean };

/**
 * Sending a verification link: posts the resend and holds the button for as long as the server would refuse another
 * (a minute after a send, or what a 429 says). `sentAt`, the status's last send, holds it the same way when that was
 * under a minute ago (just after signup), so the first click isn't a refusal.
 */
export function useSendVerification(onVerified?: () => void, sentAt?: number | null) {
  const [state, setState] = useState<SendState>({ kind: "idle" });
  const countdown = useCountdown();
  const { start } = countdown;
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || sentAt == null) return;
    seeded.current = true;
    const wait = resendWaitFrom(sentAt);
    if (wait > 0) start(wait);
    // Once, when the status first says; `start` is new each render.
  }, [sentAt]);
  async function send() {
    setState({ kind: "sending" });
    try {
      const sent = await api<{ sent: true; email: string }>("/console/auth/email/verify/resend", { method: "POST", body: {} });
      setState({ kind: "sent", email: sent.email });
      countdown.start(RESEND_COOLDOWN_SECONDS);
    } catch (caught) {
      const status = caught instanceof ApiError ? caught.status : 0;
      if (status === 409) {
        setState({ kind: "verified" });
        onVerified?.();
      } else if (status === 429) {
        const seconds = (caught as ApiError).retryAfter;
        setState({ kind: "limited", seconds });
        countdown.start(seconds ?? RESEND_COOLDOWN_SECONDS);
      } else {
        setState({ kind: "failed", unavailable: status === 503 });
      }
    }
  }
  return { state, send, wait: countdown.left };
}

/**
 * The send button: "Send link" when none is out, else "Resend link"; a spinner while sending; "Sent" for the minute
 * after this send; "Resend in 42s" in the minute after the status's last send or while a limit holds; "Try again"
 * after a send failed.
 */
export function SendLinkButton({ state, wait, first, onClick, size = "sm", className }: {
  state: SendState;
  wait: number;
  first: boolean;
  onClick: () => void;
  size?: "sm" | "default" | "lg";
  className?: string;
}) {
  const sending = state.kind === "sending";
  // Idle and waiting follows a send the status reported (`useSendVerification`'s `sentAt`): it counts down like a limit.
  const justSent = state.kind === "sent" && wait > 0;
  const label = justSent
    ? "Sent"
    : wait > 0
      ? countdownLabel("Resend", wait)
      : state.kind === "failed" ? "Try again" : first && state.kind === "idle" ? "Send link" : "Resend link";
  return (
    <Button size={size} variant="outline" className={className} disabled={sending || wait > 0} onClick={onClick}>
      {sending ? <Loader2 className="animate-spin" /> : justSent ? <Check /> : null}
      {label}
    </Button>
  );
}

const WHY = (
  <InfoTip label="Why verify your email" side="bottom" align="start">
    Verifying proves this address is yours, so you can also sign in with a Google or GitHub account that uses it.
    Nothing stops working if you skip it.
  </InfoTip>
);

/** Put away for this account in this browser; Settings › Account still shows the status. */
const hiddenKey = (tenantId: string) => `camelrun:verify-notice:${tenantId}`;
function readHidden(tenantId: string) {
  try {
    return localStorage.getItem(hiddenKey(tenantId)) === "hidden";
  } catch {
    return false;
  }
}
function writeHidden(tenantId: string) {
  try {
    localStorage.setItem(hiddenKey(tenantId), "hidden");
  } catch {
    // Blocked storage: hidden until the page reloads.
  }
}

/**
 * The notice's sentence: where the link is, and what the last send did. Always names the address; a wait shows on the
 * button only.
 */
function noticeWords(state: SendState, email: string, first: boolean): ReactNode {
  const address = (trail: string) => <Address trail={trail}>{email}</Address>;
  switch (state.kind) {
    case "sent":
      return <>We sent a new link to {address(".")} It can take a minute to arrive.</>;
    case "limited":
      return <>Open the link we sent to {address(".")}</>;
    case "failed":
      if (!state.unavailable) return <>The link to {address("")} didn't send. Try again.</>;
      return first
        ? "We can't send email right now. Try again later."
        : <>We can't send email right now. Open the link we sent to {address(",")} or try again later.</>;
    default:
      return first
        ? <>Confirm {address("")} is yours. We'll email you a link.</>
        : <>Open the link we sent to {address(".")}</>;
  }
}

/**
 * The verify notice, at the top of the page column for a password account whose email isn't verified: where the link
 * went, Resend link, Dismiss. Hidden where email can't be sent (`canSend: false`), once dismissed, and on pages that
 * say it themselves.
 */
export function VerifyEmailNotice({ me, hide }: { me: Me; hide?: boolean }) {
  const [hidden, setHidden] = useState(() => readHidden(me.tenantId));
  // Read again whenever it comes back into view (leaving Account, Get started), so a link opened meanwhile counts.
  const status = useEmailStatus(me, !hide && !hidden);
  const { state, send, wait } = useSendVerification(undefined, status.data?.sentAt);
  const data = status.data;
  if (hide || hidden || !data || !data.canSend) return null;
  if (data.verified && state.kind !== "verified") return null;
  const dismiss = () => {
    writeHidden(me.tenantId);
    setHidden(true);
  };
  if (state.kind === "verified") {
    return (
      <Alert role="status" className="mb-6">
        <BadgeCheck />
        <AlertTitle>Already verified</AlertTitle>
        <AlertDescription><Address>{data.email}</Address> is verified. You're all set.</AlertDescription>
        <AlertAction><Button size="sm" variant="ghost" onClick={() => setHidden(true)}>Dismiss</Button></AlertAction>
      </Alert>
    );
  }
  // No link out (an account from before verification, or the last one expired), or a server that doesn't say: never
  // point at an email that may no longer work; the button sends one.
  const first = !verifyLinkOut(data.sentAt);
  return (
    <Alert role="status" className="mb-6">
      <Mail />
      <AlertTitle className="flex items-center gap-1">Verify your email{WHY}</AlertTitle>
      <AlertDescription aria-live="polite">{noticeWords(state, data.email, first)}</AlertDescription>
      <AlertAction>
        <SendLinkButton state={state} wait={wait} first={first} onClick={() => void send()} />
        <Button size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>
      </AlertAction>
    </Alert>
  );
}

/**
 * Settings › Account's email status for a password account: "Verified", or "Not verified" with Send link / Resend
 * link and what the last send did. Google and GitHub accounts show nothing here: their address is proven.
 */
export function EmailVerification({ me }: { me: Me }) {
  const status = useEmailStatus(me);
  const { state, send, wait } = useSendVerification(() => void status.reload(), status.data?.sentAt);
  const data = status.data;
  if (me.signIn !== "password" || !data) return null;
  const dot = <span aria-hidden="true" className="text-muted-foreground">·</span>;
  if (data.verified) {
    return (
      <>
        {dot}
        <span className="text-muted-foreground inline-flex items-center gap-1">
          <BadgeCheck className="size-3.5" aria-hidden="true" />Verified
        </span>
      </>
    );
  }
  // The status and its reason stay; a failed send says so after them (a sent link shows on the button).
  const failed = state.kind === "failed" ? (state.unavailable ? "Email can't be sent right now" : "Didn't send") : undefined;
  return (
    <>
      {dot}
      <span aria-live="polite" className="text-muted-foreground inline-flex min-w-0 flex-wrap items-center gap-1">
        Not verified{WHY}{failed && <span>· {failed}</span>}
      </span>
      {data.canSend && (
        // At the row's right edge like Sign out and Link it; on phones, its own line at the left, like them.
        <span className="max-sm:mt-1 max-sm:basis-full sm:ml-auto">
          <SendLinkButton state={state} wait={wait} first={!verifyLinkOut(data.sentAt)} onClick={() => void send()} size="default" />
        </span>
      )}
    </>
  );
}

/** A signed-out send: the server answers the same for every well-formed address, so "sent" means asked. */
type SignedOutSend =
  | { kind: "updating" }
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent" }
  /** 429: the button counts the wait down. */
  | { kind: "limited" }
  /** 403: the Turnstile check failed; 503: email can't be sent right now; otherwise something else failed. */
  | { kind: "failed"; reason: "challenge" | "unavailable" | "other" };

/** The line under the button: what the last send did. Nothing while idle or sending. */
function signedOutWords(state: SignedOutSend): string | undefined {
  if (state.kind === "updating") return "Updating, back in a minute. Please try again shortly.";
  if (state.kind === "sent") return "Sent. Use the link in the newest email.";
  // A limit can be the address's or the network's, so this never claims a link is out: only where to look if one is.
  if (state.kind === "limited") return "Sending is paused after several tries. If a newer email arrived, use its link.";
  if (state.kind !== "failed") return undefined;
  if (state.reason === "challenge") return "We couldn't check that you're a person. Try again.";
  if (state.reason === "unavailable") return "Email can't be sent right now. Try again later.";
  return "The link didn't send. Try again.";
}

/**
 * A new verification link for someone who can't sign in yet (`POST /console/auth/email/verify/resend` with
 * `{ email, turnstileToken }`): the Turnstile check (action `verify_resend`) where the server uses one, a full-width
 * button that waits out the one-a-minute limit and a 429's wait, and a line on what happened. The answer is the same
 * whether or not the address needs a link, so the words never say more than that it was asked.
 *
 * The verify page uses it for an expired or replaced link; the team invite page can use it for a signup waiting on
 * its email:
 *
 *   <ResendVerificationLink email="maya@example.com" onSent={() => setSent(true)} />
 *   <ResendVerificationLink email="maya@example.com" label="Send again" variant="outline" size="default" waitFirst={60} />
 */
export function ResendVerificationLink({ email, label = "Send a new link", variant = "default", size = "lg", waitFirst = 0, onSent }: {
  email: string;
  label?: string;
  variant?: "default" | "outline";
  size?: "default" | "lg";
  /** Seconds to hold the button at first, when a link just went out. */
  waitFirst?: number;
  /** After a send, so the page can say "Check your email" in place of this. */
  onSent?: () => void;
}) {
  const methods = useApi<{ turnstile_site_key?: string | null }>("/console/auth/methods");
  const siteKey = methods.data?.turnstile_site_key;
  const [state, setState] = useState<SignedOutSend>({ kind: "idle" });
  const [turnstileToken, setTurnstileToken] = useState("");
  const [challengeAttempt, setChallengeAttempt] = useState(0);
  // Asked before the check passed (it runs unseen for a second or two, or waits on a click): it sends once the check
  // does, so the button is never grey for a check the person can't see.
  const [queued, setQueued] = useState(false);
  const [asking, setAsking] = useState(false);
  const countdown = useCountdown();
  const { start } = countdown;
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (waitFirst > 0) start(waitFirst);
  });
  const ready = !methods.loading && (!siteKey || !!turnstileToken);
  useEffect(() => {
    if (!queued || !ready) return;
    setQueued(false);
    void send();
    // `send` reads this render's token, the one `ready` just saw.
  }, [queued, ready]);

  async function send() {
    setState({ kind: "sending" });
    try {
      await api("/console/auth/email/verify/resend", { method: "POST", manualRetry: !!siteKey, body: { email, ...(siteKey ? { turnstileToken } : {}) } });
      setState({ kind: "sent" });
      countdown.start(RESEND_COOLDOWN_SECONDS);
      onSent?.();
    } catch (caught) {
      if (isUpdating(caught)) return setState({ kind: "updating" });
      const status = caught instanceof ApiError ? caught.status : 0;
      if (status === 429) {
        setState({ kind: "limited" });
        countdown.start(retryAfterOf(caught) ?? RESEND_COOLDOWN_SECONDS);
      } else {
        setState({ kind: "failed", reason: status === 403 ? "challenge" : status === 503 ? "unavailable" : "other" });
      }
    } finally {
      // A Turnstile token is good for one request.
      setChallengeAttempt(attempt => attempt + 1);
    }
  }

  const waiting = countdown.left > 0;
  // Queued behind an unseen check reads as sending; behind a box that asks for a click, the line points at it. Either
  // way the button holds, so a second press can't look like a second email.
  const busy = state.kind === "sending" || (queued && !asking);
  const words = queued && asking ? "Check the box to send the link." : signedOutWords(state);
  return (
    <div className="relative grid gap-3">
      {/* Waiting out a limit reads like Try again elsewhere: outlined, counting down. */}
      <Button
        size={size}
        variant={waiting ? "outline" : variant}
        className="w-full"
        disabled={busy || queued || waiting}
        onClick={() => (ready ? void send() : setQueued(true))}
      >
        {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
        {countdownLabel(label, countdown.left)}
      </Button>
      {/* Under the button: when Cloudflare asks for a click, nothing the person is reaching for moves. */}
      <Turnstile siteKey={siteKey} action="verify_resend" onToken={setTurnstileToken} resetKey={challengeAttempt} quiet onAsking={setAsking} />
      <p aria-live="polite" className="text-muted-foreground text-center text-[13px]/5 text-pretty empty:hidden">{words}</p>
    </div>
  );
}

/** Once per reset: the console opens signed in, and says once that other browsers were signed out. */
let passwordChanged: boolean | undefined;

export function PasswordChangedNotice() {
  const [shown, setShown] = useState(() => (passwordChanged ??= takePasswordChanged()));
  if (!shown) return null;
  return (
    <Alert role="status" className="mb-6">
      <KeyRound />
      <AlertTitle>Password changed</AlertTitle>
      <AlertDescription>You're signed in here and signed out in other browsers. Your API keys and agents keep working.</AlertDescription>
      <AlertAction>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            passwordChanged = false;
            setShown(false);
          }}
        >
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  );
}

/** The console's account-email notices, in the shell's notice stack. `hideVerify` where a page says it itself. */
export function AccountEmailNotices({ me, hideVerify }: { me: Me; hideVerify?: boolean }) {
  return (
    <>
      <PasswordChangedNotice />
      <VerifyEmailNotice me={me} hide={hideVerify} />
    </>
  );
}
