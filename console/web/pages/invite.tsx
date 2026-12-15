import { useEffect, useState, type ReactNode } from "react";
import { Ban, CircleCheck, Clock, Github, Link2Off, Loader2, Mail, TriangleAlert } from "lucide-react";
import type { ApiError } from "@/lib/api";
import { Avatar, AvatarFallback, initials } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { PixelButton } from "@/components/ui/pixel-button";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { AuthLayout } from "@/components/auth-layout";
import { GoogleMark } from "@/components/ui/logo";
import { ErrorAlert } from "@/components/common";
import { api, useApi } from "@/lib/api";
import {
  acceptInvite, expiryLabel, joinedPath, listTeams, namedAfter, ownsInvite, resendConfirmation, switchTeam,
  type InviteLookup, type Role,
} from "@/lib/team";
import { signInError, SignInNotice } from "@/pages/sign-in";
import { acceptedNext, PasswordForm, SignUpForm } from "@/pages/password-sign-in";
import { cn } from "@/lib/utils";

interface Methods {
  github?: boolean;
  google?: boolean;
  password?: boolean;
  signup?: boolean;
  turnstile_site_key?: string | null;
}

const LINK = "text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** The top of every state: the headline and one or two sentences, centred like sign-in's, under an icon when it ended. */
function Lead({ mark, title, children }: { mark?: ReactNode; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      {mark && <div className="mb-2">{mark}</div>}
      <h1 className="text-xl/7 font-semibold tracking-tight text-balance">{title}</h1>
      {children && <div className="text-muted-foreground text-sm/5 text-balance">{children}</div>}
    </div>
  );
}

/** A state with nothing to join: an icon in a square, what happened, what to do. */
function Ended({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <Lead mark={<IconMark>{icon}</IconMark>} title={title}>
        {children}
      </Lead>
      {action}
    </div>
  );
}

const asRole = (role: Role | undefined) => (role === "admin" ? "an admin" : "a member");

/** "Northwind"; or "Ana Ruiz's team" for a team still named after the person who invited you ("Ana"). */
function teamTitle(invite: InviteLookup): string {
  const team = invite.team?.name?.trim();
  const inviter = invite.inviter?.name?.trim();
  if (team && inviter && namedAfter(team, inviter)) return `${inviter}${/s$/i.test(inviter) ? "'" : "'s"} team`;
  return team || "the team";
}

/**
 * Accepting can fail because the invite ended meanwhile (the page then says how), because this account can't use it
 * (another address, or one not confirmed yet: the page then shows that state), or because there's no room.
 */
function joinError(caught: unknown, team: string, inviter: string | undefined): { recheck: boolean; title?: string; message: string } {
  const error = caught as ApiError;
  switch (error.code) {
    case "team_invite_expired":
    case "team_invite_revoked":
    case "team_invite_used":
    case "team_invite_not_found":
    case "team_invite_wrong_account":
    case "team_invite_email_unverified":
      return { recheck: true, message: error.message };
    case "team_full":
      return { recheck: false, title: `${team} is full`, message: `It has as many people as a team can have. Ask ${inviter ?? "the person who invited you"} to make room, then try again.` };
    case "team_membership_limit":
      return { recheck: false, title: "You're on too many teams", message: "You're on as many teams as one person can be. Leave one from its Team page, then try again." };
    default:
      return { recheck: false, message: error.message };
  }
}

/** Joining was refused for room, not for the invite or the account. */
const LIMITS = new Set(["team_full", "team_membership_limit"]);
/** The invite can't be used by anyone any more. */
const ENDED = new Set(["team_invite_expired", "team_invite_revoked", "team_invite_used", "team_invite_not_found"]);

type Provider = "github" | "google";
/** Which button sent this tab to Google or GitHub, so a refusal can name it when the tab comes back. */
const PROVIDER_KEY = "cr.invite.provider";
/** This tab just made an account through the invite, so the confirmation email is on its way. */
const sentKey = (token: string) => `cr.invite.sent.${token}`;

function stored(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { /* Private modes may refuse storage: the page just says less. */ }
}

/** What Google or GitHub sent back (`?error=`), with the provider this tab went to. */
interface Returned { code: string; provider?: Provider }

function readReturned(): Returned | undefined {
  const code = new URLSearchParams(location.search).get("error")?.trim();
  if (!code) return undefined;
  const provider = stored(PROVIDER_KEY);
  return { code, provider: provider === "github" || provider === "google" ? provider : undefined };
}

/**
 * An invite link, `/console/invite/<token>`: for some people the first camelRun page they ever see. It says who invited
 * them to which team, then offers one way in. Only an account that owns the invited address, confirmed, can join, so:
 * signed out, sign up or sign in with that address; signed in with it, Join; signed in with another address, use the
 * invited one instead. A new password account must confirm the address first: until it opens the link in that email
 * (which confirms it and joins the team, signing the person in) it isn't signed in, and this page says to check their
 * email. Already on the team, Open. A link that no longer works says why and what to do.
 */
export function InvitePage({ token }: { token: string }) {
  const path = `/console/auth/invites/${encodeURIComponent(token)}`;
  // While someone confirms their address (in their inbox, often another tab), keep looking, so this page moves on. A
  // hidden tab catches up when it's back. Not more often: the server answers 60 lookups per 10 minutes from one address.
  const [waiting, setWaiting] = useState(false);
  const lookup = useApi<InviteLookup>(path, waiting ? 20_000 : undefined);
  const teamsOff = lookup.error?.code === "teams_disabled";
  // A link that isn't an invite here (or a server with teams off) has nothing to find.
  const invite = lookup.data ?? (lookup.error?.status === 404 ? { status: "not_found" as const } : undefined);
  const recheck = () => void lookup.reload();
  const [returned] = useState(readReturned);
  // Signed up (or signed in) with a password that isn't confirmed yet: there's no session until it is, so this tab
  // remembers it, and reloading keeps saying to check the email. Back from Google or GitHub with an address that isn't
  // confirmed (`provider`), this browser holds no signup cookie, so the link asks for the password here too.
  const [pending, setPending] = useState<"sent" | "ask" | "provider" | undefined>(() =>
    stored(sentKey(token)) ? "sent" : returned?.code === "team_invite_email_unverified" ? "provider" : undefined);
  const awaitConfirmation = (sent: boolean) => {
    if (sent) store(sentKey(token), String(Date.now()));
    setPending(sent ? "sent" : "ask");
  };
  const leavePending = () => {
    store(sentKey(token), null);
    setPending(undefined);
  };
  // Said once: a reload or the way back here starts clean.
  useEffect(() => {
    store(PROVIDER_KEY, null);
    if (!returned) return;
    const url = new URL(location.href);
    url.searchParams.delete("error");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  }, [returned]);

  const state = invite && inviteState(invite, !!pending);
  // The team this page was waiting on, for when the confirmation link has joined it (the invite then reads as used).
  const [waitedFor, setWaitedFor] = useState<string>();
  const waitingTeam = state === "confirm" && invite ? teamTitle(invite) : undefined;
  useEffect(() => {
    if (!state) return;
    setWaiting(state === "confirm");
    if (waitingTeam) setWaitedFor(waitingTeam);
  }, [state, waitingTeam]);

  useEffect(() => {
    document.title = invite?.status === "valid" && invite.team?.name ? `Join ${teamTitle(invite)} · camelRun` : "Team invite · camelRun";
  }, [invite]);

  return (
    <AuthLayout>
      {teamsOff ? (
        <Ended
          icon={<Link2Off />}
          title="Teams aren't available here yet"
          action={<Button size="lg" variant="outline" className="w-full" render={<a href="/console/" />}>Go to camelRun</Button>}
        >
          This camelRun doesn't have teams switched on, so the invite can't be used yet. Ask the person who invited you about it.
        </Ended>
      ) : !invite ? (
        lookup.error ? (
          <Ended
            icon={<TriangleAlert />}
            title="This invite didn't load"
            action={<Button size="lg" variant="outline" className="w-full" onClick={() => void lookup.reload()}>Try again</Button>}
          >
            {lookup.error.message}
          </Ended>
        ) : <LoadingInvite />
      ) : state === "member" ? (
        <AlreadyMember invite={invite} token={token} onEnded={recheck} />
      ) : state === "other" ? (
        <WrongAccount invite={invite} />
      ) : state === "confirm" ? (
        <ConfirmEmail
          invite={invite}
          token={token}
          sent={invite.signedIn ? !!stored(sentKey(token)) : pending === "sent"}
          here={pending !== "provider"}
          onChanged={recheck}
          onLeave={invite.signedIn ? undefined : leavePending}
        />
      ) : state === "join" ? (
        <JoinSignedIn invite={invite} token={token} onEnded={recheck} returned={returned} />
      ) : state === "signed-out" ? (
        <JoinSignedOut invite={invite} token={token} returned={returned} onPending={awaitConfirmation} onEnded={recheck} />
      ) : invite.status === "accepted" && waitedFor ? (
        <Confirmed team={waitedFor} />
      ) : (
        <InviteEnded invite={invite} />
      )}
    </AuthLayout>
  );
}

type InviteState = "member" | "other" | "confirm" | "join" | "signed-out" | "ended";

function inviteState(invite: InviteLookup, pending: boolean): InviteState {
  if (invite.status !== "valid") return "ended";
  if (invite.alreadyMember) return "member";
  if (!invite.signedIn) return pending ? "confirm" : "signed-out";
  if (!ownsInvite(invite)) return "other";
  if (invite.signedIn.verified === false) return "confirm";
  return "join";
}

function LoadingInvite() {
  return (
    <div className="flex flex-col items-center gap-3" aria-busy="true" aria-label="Loading the invite">
      <Skeleton className="h-6 w-56" />
      <Skeleton className="h-4 w-64" />
      <Skeleton className="mt-4 h-10 w-full" />
    </div>
  );
}

/** Who invited you, and what joining means: their agents and keys, paid for by them. */
function invitedLine(invite: InviteLookup) {
  const who = invite.inviter?.name?.trim() || "Someone";
  return `${who} invited you to join as ${asRole(invite.role)}. You'll use the team's AI agents and API keys, and its credit pays for what you run. Joining is free.`;
}

/** The small print under the choices: how long the link works. */
function Fine({ invite }: { invite: InviteLookup }) {
  if (!invite.expiresAt) return null;
  return <p className="text-muted-foreground text-center text-xs/4 text-balance">{expiryLabel(invite.expiresAt)}</p>;
}

/** Signs out and opens this invite again, signed out (without anything Google or GitHub sent back). */
async function signOutAndReturn() {
  await api("/console/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
  location.assign(location.pathname);
}

/** A quiet card with a square on the left (initials, or an icon), a small label and an address. */
function IdentityCard({ mark, label, value, action, note, warn = false }: {
  mark: ReactNode;
  label: string;
  value: string;
  action?: ReactNode;
  note?: ReactNode;
  warn?: boolean;
}) {
  return (
    <div className={cn("bg-card grid gap-3 border p-3", warn && "border-l-foreground border-l-3")}>
      <div className="flex min-w-0 items-center gap-3">
        {mark}
        <div className="min-w-0 flex-1 text-left">
          <p className="text-muted-foreground text-xs/4">{label}</p>
          <p className="truncate text-[13px]/5 font-medium" title={value}>{value}</p>
        </div>
        {action}
      </div>
      {note && <p className="text-[13px]/5 text-pretty">{note}</p>}
    </div>
  );
}

function PersonMark({ name }: { name: string }) {
  return <Avatar size="lg" aria-hidden="true"><AvatarFallback>{initials(name)}</AvatarFallback></Avatar>;
}

/**
 * The address the invite is for: signed out, the one thing to get right before choosing a way in (a personal Google
 * account won't do when the invite went to a work address).
 */
function InvitedAddress({ email }: { email: string }) {
  return (
    <IdentityCard
      mark={<span aria-hidden="true" className="bg-muted text-muted-foreground flex size-10 shrink-0 items-center justify-center border [&_svg]:size-4"><Mail /></span>}
      label="Only this address can join"
      value={email}
      note={<span className="text-muted-foreground">Use a Google or GitHub account with this address, or join with email.</span>}
    />
  );
}

/** Signed in with the invited address: who you are, with a way to be someone else. */
function SignedInCard({ invite }: { invite: InviteLookup }) {
  const person = invite.signedIn!;
  const name = person.name?.trim() || person.email || "You";
  const [busy, setBusy] = useState(false);
  return (
    <IdentityCard
      mark={<PersonMark name={name} />}
      label="Signed in as"
      value={person.email ?? name}
      action={
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => { setBusy(true); void signOutAndReturn(); }}
          className="text-muted-foreground hover:text-foreground shrink-0"
        >
          {busy && <Loader2 className="animate-spin" />}Switch account
        </Button>
      }
    />
  );
}

function JoinSignedIn({ invite, token, onEnded, returned }: { invite: InviteLookup; token: string; onEnded: () => void; returned?: Returned }) {
  const team = teamTitle(invite);
  const [busy, setBusy] = useState(false);
  // Signed in on the way here, joining hit a limit: say so, with Try again.
  const [error, setError] = useState<{ title?: string; message: string } | undefined>(() =>
    returned && LIMITS.has(returned.code) ? joinError({ code: returned.code }, team, invite.inviter?.name?.trim() || undefined) : undefined);

  async function join() {
    // A retry keeps the last error (and its Try again button) on screen until there's a new answer.
    setBusy(true);
    try {
      const { team: joined } = await acceptInvite(token);
      location.assign(joinedPath(joined.id));
    } catch (caught) {
      const failed = joinError(caught, team, invite.inviter?.name?.trim() || undefined);
      if (failed.recheck) onEnded();
      else setError(failed);
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Lead title={`Join ${team}`}>
        <p>{invitedLine(invite)}</p>
      </Lead>
      <ErrorAlert error={error?.message} title={error?.title ?? "You didn't join yet"} className="mb-0" />
      <SignedInCard invite={invite} />
      {error ? (
        // Joining didn't work (the team is full, or you're on too many): the way on is to try again once it's fixed.
        <Button size="lg" variant="outline" className="w-full" disabled={busy} onClick={() => void join()}>
          {busy && <Loader2 className="animate-spin" />}Try again
        </Button>
      ) : (
        <div className="grid gap-3">
          <PixelButton size="hero" className="w-full" onClick={() => void join()} disabled={busy} loading={busy}>
            {team.length <= 24 ? `Join ${team}` : "Join the team"}
          </PixelButton>
          <p className="text-muted-foreground text-center text-xs/4 text-balance">Your own agents and credit stay as they are.</p>
        </div>
      )}
    </div>
  );
}

/**
 * Signed in with another address than the invited one. That account can't join (the invite is the invited person's
 * alone), so the way on is the invited address: sign out, then sign in or sign up with it. Or have the invite sent to
 * the address you're signed in with.
 */
function WrongAccount({ invite }: { invite: InviteLookup }) {
  const team = teamTitle(invite);
  const person = invite.signedIn!;
  const name = person.name?.trim() || person.email || "You";
  const current = person.email ?? name;
  const inviter = invite.inviter?.name?.trim() || "the person who invited you";
  const [leaving, setLeaving] = useState(false);
  return (
    <div className="flex flex-col gap-6">
      <Lead title={`Join ${team}`}>
        <p>{invitedLine(invite)}</p>
      </Lead>
      <IdentityCard
        warn
        mark={<PersonMark name={name} />}
        label="Signed in as"
        value={current}
        note={<>This invite is only for <span className="font-medium break-words">{invite.email}</span>.</>}
      />
      <div className="grid gap-3">
        <Button size="lg" className="w-full min-w-0" disabled={leaving} onClick={() => { setLeaving(true); void signOutAndReturn(); }}>
          {leaving && <Loader2 className="animate-spin" />}
          <span className="truncate">Sign out and use {invite.email}</span>
        </Button>
        <p className="text-muted-foreground text-center text-xs/4 text-balance">
          Signing out doesn't affect {current}. Want that one on the team? Ask {inviter} to invite it.
        </p>
      </div>
      <p className="text-center text-sm">
        <a href="/console/" className={cn(LINK, "text-muted-foreground hover:text-foreground break-words")}>Keep using {current}</a>
      </p>
    </div>
  );
}

/** An icon in a square, above a headline: for a state that waits on something, or has ended. */
const IconMark = ({ children }: { children: ReactNode }) => (
  <span className="bg-card text-muted-foreground flex size-12 items-center justify-center border [&_svg]:size-5">{children}</span>
);

/**
 * The invited address isn't confirmed yet. For an account made through this invite (signed out until then), the link in
 * the confirmation email confirms it and joins the team in one step. Signed in with an older account, the link only
 * confirms the address, and this page, still looking, then offers Join. Right after signing up through this invite,
 * that email is on its way. Otherwise (signing in before confirming, or an older account) any email from before may be
 * old or gone, so the page offers to send one. Each new link replaces the last, so the page says to open the newest.
 * Signed out, they can go back to the invite's choices; signed in, they can switch account.
 */
function ConfirmEmail({ invite, token, sent: sentBefore, here, onChanged, onLeave }: {
  invite: InviteLookup;
  token: string;
  sent: boolean;
  /** Signed out: this browser signed up or gave the right password, so the link joins here without asking again. */
  here: boolean;
  onChanged: () => void;
  onLeave?: () => void;
}) {
  const team = teamTitle(invite);
  const email = invite.email ?? invite.signedIn?.email ?? "your address";
  const [sent, setSent] = useState(sentBefore);
  const [busy, setBusy] = useState(false);
  // What the last try said, under the button: sent, one went out a moment ago (so not again yet), or couldn't.
  const [outcome, setOutcome] = useState<"sent" | "recent" | "failed">();
  // Sending again is held back a while (the server allows about one a minute): until then the button counts down.
  const [until, setUntil] = useState(0);
  const now = useNow(until > Date.now());
  const left = Math.max(0, Math.ceil((until - now) / 1000));

  async function send() {
    setBusy(true);
    setOutcome(undefined);
    try {
      await resendConfirmation(token);
      store(sentKey(token), String(Date.now()));
      setSent(true);
      setOutcome("sent");
      setUntil(Date.now() + 60_000);
    } catch (caught) {
      const error = caught as ApiError;
      if (error.code === "email_already_verified") {
        // Confirmed meanwhile (in another tab, or on another device): the page moves on by itself.
        onChanged();
      } else if (error.status === 429) {
        setSent(true);
        setOutcome("recent");
        setUntil(Date.now() + (error.retryAfter ?? 60) * 1000);
      } else {
        setOutcome("failed");
      }
    } finally {
      setBusy(false);
    }
  }

  const address = <span className="text-foreground font-medium break-words">{email}</span>;
  // Signed out, this browser signed up (or gave the right password): the link joins here at once, elsewhere after the password.
  const open = invite.signedIn
    ? `Open it to confirm your address, then come back to this invite to join ${team}.`
    : here
      ? `Open it in this browser to join ${team} right away; anywhere else, it asks for your password first.`
      : `Open it to confirm your address and join ${team}; it asks for your password, or lets you set one.`;
  const note = outcome ? NOTES[outcome] : sentBefore ? "Not there? Check your spam folder." : undefined;
  return (
    <div className="flex flex-col gap-6">
      <Lead mark={<IconMark><Mail /></IconMark>} title={`Confirm your email to join ${team}`}>
        {sent
          ? <p>We sent a link to {address}. {open}</p>
          : <p>We'll email a link to {address}. {open}</p>}
      </Lead>
      <div className="grid gap-3">
        {sent ? (
          <Button size="lg" variant="outline" className="w-full tabular-nums" disabled={busy || left > 0} onClick={() => void send()}>
            {busy && <Loader2 className="animate-spin" />}
            {left > 0 ? `Send a new link in ${clock(left)}` : "Send a new link"}
          </Button>
        ) : (
          <PixelButton size="hero" className="w-full" disabled={busy} loading={busy} onClick={() => void send()}>Email me a link</PixelButton>
        )}
        <p role="status" className={cn("text-center text-xs/4 text-balance empty:hidden", outcome === "failed" ? "text-destructive" : "text-muted-foreground")}>{note}</p>
      </div>
      {invite.signedIn && <SignedInCard invite={invite} />}
      {onLeave && (
        <p className="text-center text-sm">
          <button type="button" className={cn(LINK, "text-muted-foreground hover:text-foreground cursor-pointer")} onClick={onLeave}>Back to the invite</button>
        </p>
      )}
    </div>
  );
}

/** Under the confirmation email's button, after a try. */
const NOTES = {
  sent: "Sent. Open the newest email from us, and check spam if it isn't there.",
  recent: "We sent one a moment ago. Open the newest email from us, and check spam if it isn't there.",
  failed: "The email couldn't be sent just now. Try again in a few minutes.",
};

/** "0:45", "4:00". */
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** The time, every second while `ticking`. */
function useNow(ticking: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/** The confirmation link joined the team (opened in another tab or on another device) while this page waited. */
function Confirmed({ team }: { team: string }) {
  return (
    <Ended
      icon={<CircleCheck />}
      title={`You joined ${team}`}
      action={<PixelButton size="hero" className="w-full" onClick={() => location.assign("/console/")}>{team.length <= 24 ? `Open ${team}` : "Open the team"}</PixelButton>}
    >
      Your email is confirmed.
    </Ended>
  );
}

function AlreadyMember({ invite, token, onEnded }: { invite: InviteLookup; token: string; onEnded: () => void }) {
  const team = teamTitle(invite);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function open() {
    setBusy(true);
    setError(undefined);
    try {
      if (ownsInvite(invite) && invite.signedIn?.verified !== false) {
        // You're on the team already: accepting uses up the invite, switches this browser to the team and changes
        // nothing else.
        await acceptInvite(token);
      } else {
        // The invite is for another address, so it isn't yours to use: just switch to the team.
        await switchToTeamNamed(invite.team?.name);
      }
      location.assign("/console/");
    } catch (caught) {
      const failed = joinError(caught, team, invite.inviter?.name?.trim() || undefined);
      if (failed.recheck) onEnded();
      else setError(failed.message);
      setBusy(false);
    }
  }
  // (Already on the team, there's no room or team limit to hit.)
  return (
    <div className="flex flex-col gap-6">
      <Lead title={`You're already on ${team}`}>
        <p>Signed in as {invite.signedIn?.email ?? invite.signedIn?.name}. There's nothing more to do.</p>
      </Lead>
      <ErrorAlert error={error} title={`${team} didn't open`} className="mb-0" />
      <PixelButton size="hero" className="w-full" onClick={() => void open()} disabled={busy} loading={busy}>
        {team.length <= 24 ? `Open ${team}` : "Open the team"}
      </PixelButton>
    </div>
  );
}

/**
 * Switches this browser to your team with this name. The invite names its team but doesn't identify it, so with two of
 * yours named alike the console opens where you were.
 */
async function switchToTeamNamed(name: string | undefined) {
  const { teams } = await listTeams();
  const named = teams.filter(team => team.name === name);
  if (named.length === 1 && !named[0].active) await switchTeam(named[0].id);
}

type Mode = "signup" | "signin";

/** Google or GitHub signed someone in with an account that doesn't have the invited address. */
function wrongAccountMessage(returned: Returned, email: string | undefined): { title: string; message: string } {
  const address = email ?? "the address the invite was sent to";
  // Google asks which account every time, so trying again is the way; GitHub signs straight back in to the same one.
  if (returned.provider === "google") {
    return {
      title: `That Google account isn't ${address}`,
      message: "This invite is only for that address. Try again and pick the Google account for it, or join with email if it isn't on Google.",
    };
  }
  if (returned.provider === "github") {
    return {
      title: `That GitHub account doesn't have ${address}`,
      message: "This invite is only for that address. Add it to that GitHub account as a verified email and try again, or join with email.",
    };
  }
  return {
    title: `That account doesn't use ${address}`,
    message: "This invite is only for that address. Use a Google or GitHub account with it, or join with email.",
  };
}

function JoinSignedOut({ invite, token, returned, onPending, onEnded }: {
  invite: InviteLookup;
  token: string;
  returned?: Returned;
  /** A password account that has to confirm its address first; `sent` when the email just went out. */
  onPending: (sent: boolean) => void;
  /** The invite ended meanwhile: look again, and the page says how. */
  onEnded: () => void;
}) {
  const team = teamTitle(invite);
  const methods = useApi<Methods>("/console/auth/methods");
  const [mode, setMode] = useState<Mode>("signup");
  const [emailOpen, setEmailOpen] = useState(false);
  const [busy, setBusy] = useState<Provider>();
  const [error, setError] = useState<{ title: string; message: string } | undefined>(() => {
    if (!returned) return undefined;
    if (returned.code === "team_invite_wrong_account") return wrongAccountMessage(returned, invite.email);
    if (LIMITS.has(returned.code)) {
      const failed = joinError({ code: returned.code }, team, invite.inviter?.name?.trim() || undefined);
      return { title: failed.title ?? "You didn't join yet", message: failed.message };
    }
    const message = signInError(returned.code, { email: true });
    return message ? { title: "Sign-in didn't finish", message } : undefined;
  });
  const m = methods.data;
  const providers = !!(m?.github || m?.google);
  // A new email account has to confirm its address before it can join, so a server that can't send email makes none.
  const signup = m?.signup !== false && invite.emailSignup !== false;
  // Back from Google or GitHub with the wrong account: the alert says which address to use (in place of the card), and
  // Google's button offers its account list again.
  const wrongProvider = returned?.code === "team_invite_wrong_account" && !!error;
  const providerVariant = emailOpen ? "secondary" : "primary";
  // Email alone needs no button to open it.
  const showEmail = !!m?.password && (emailOpen || !providers);

  async function oauth(provider: Provider) {
    setBusy(provider);
    setError(undefined);
    try {
      const { url } = await api<{ url: string }>(`/console/auth/${provider}`, { method: "POST", body: { teamInvite: token } });
      store(PROVIDER_KEY, provider);
      location.assign(url);
    } catch (caught) {
      setError({ title: "Sign-in didn't finish", message: (caught as Error).message });
      setBusy(undefined);
    }
  }

  // Signed in by email with the invite in hand, the server says where to go: the team, or back to this page to say why
  // the invite couldn't be used, or an app's connection (ChatGPT, Codex, Claude) this browser started first. A new
  // account isn't signed in yet: it confirms its address first (the email is on its way). A server that says none of
  // that gets the invite accepted here.
  async function finish(result: { next?: string; pendingVerification?: boolean }) {
    if (result.pendingVerification) {
      onPending(mode === "signup");
      return;
    }
    const next = result.next;
    if (next && (next.startsWith("/console/?joined=") || next.startsWith("/console/invite/") || acceptedNext(next, undefined))) {
      location.assign(next);
      return;
    }
    try {
      const { team: joined } = await acceptInvite(token);
      location.assign(joinedPath(joined.id));
    } catch (caught) {
      if (!joinError(caught, team, undefined).recheck) throw caught;
      location.assign(location.pathname);
    }
  }
  const refused = (caught: unknown) => {
    const refusal = caught as ApiError;
    // An account made through another invite waits on that one: the server sends it to that invite's page.
    if (refusal.next?.startsWith("/console/invite/") && new URL(refusal.next, location.origin).pathname !== location.pathname) {
      location.assign(refusal.next);
      return true;
    }
    // A password account that hasn't confirmed its address can't sign in through the invite until it does.
    if (refusal.code === "team_invite_email_unverified") {
      onPending(false);
      return true;
    }
    // The invite ended while the form was open.
    if (refusal.code && ENDED.has(refusal.code)) {
      onEnded();
      return true;
    }
    return false;
  };

  return (
    <div className="flex flex-col gap-6">
      <Lead title={`Join ${team} on camelRun`}>
        <p>{invitedLine(invite)}</p>
      </Lead>

      <SignInNotice code={returned?.code} error={error?.message} title={error?.title} />

      {invite.email && !wrongProvider && <InvitedAddress email={invite.email} />}

      {!m ? (
        <div className="grid gap-3"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>
      ) : (
        <div className="flex flex-col gap-3">
          {m.github && (
            <PixelButton size="hero" variant={providerVariant} className="w-full" disabled={!!busy} loading={busy === "github"} onClick={() => void oauth("github")}>
              {busy !== "github" && <Github className="size-3.5" aria-hidden="true" />}
              Join with GitHub
            </PixelButton>
          )}
          {m.google && (
            <PixelButton size="hero" variant={providerVariant} className="w-full" disabled={!!busy} loading={busy === "google"} onClick={() => void oauth("google")}>
              {busy !== "google" && <GoogleMark className="size-3.5" />}
              {wrongProvider && returned?.provider === "google" ? "Try Google again" : "Join with Google"}
            </PixelButton>
          )}
          {m.password && providers && (
            <>
              <div className="text-muted-foreground flex items-center gap-3 text-xs">
                <Separator className="flex-1" />or<Separator className="flex-1" />
              </div>
              {!emailOpen && (
                <Button size="lg" variant="outline" className="w-full" onClick={() => setEmailOpen(true)}>Join with email</Button>
              )}
            </>
          )}
          {m.password && (
            <Collapsible open={showEmail}>
              <CollapsibleContent>
                <div className="grid gap-4 pt-1">
                  {mode === "signup" && signup ? (
                    <SignUpForm
                      onSignedIn={() => undefined}
                      finish={finish}
                      defaultEmail={invite.email}
                      lockEmail
                      teamInvite={token}
                      onRefused={refused}
                      turnstileSiteKey={m.turnstile_site_key}
                      submitLabel="Create account"
                      footnote={<>Next, open the link we email to {invite.email} to confirm it's yours. That joins you to {team}.</>}
                      focusOnOpen={emailOpen}
                    />
                  ) : (
                    <PasswordForm
                      onSignedIn={() => undefined}
                      finish={finish}
                      defaultEmail={invite.email}
                      lockEmail
                      teamInvite={token}
                      onRefused={refused}
                      turnstileSiteKey={m.turnstile_site_key}
                      submitLabel="Sign in and join"
                      focusOnOpen={emailOpen}
                      // A reset needs email too; after it, sign-in comes back here.
                      forgotPasswordHref={invite.emailSignup !== false
                        ? `/console/forgot-password?next=${encodeURIComponent(`/console/invite/${encodeURIComponent(token)}`)}`
                        : undefined}
                    />
                  )}
                  {signup && (
                    <p className="text-muted-foreground text-center text-sm">
                      {mode === "signup" ? "Have a camelRun account? " : "New to camelRun? "}
                      <button type="button" className={cn(LINK, "cursor-pointer")} onClick={() => setMode(mode === "signup" ? "signin" : "signup")}>
                        {mode === "signup" ? "Sign in" : "Create an account"}
                      </button>
                    </p>
                  )}
                  {/* No new email accounts here: someone new joins with a provider. */}
                  {!signup && providers && (
                    <p className="text-muted-foreground text-center text-sm">
                      New to camelRun? Join with {m.github && m.google ? "GitHub or Google" : m.github ? "GitHub" : "Google"}.
                    </p>
                  )}
                </div>
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>
      )}
      <Fine invite={invite} />
    </div>
  );
}

function InviteEnded({ invite }: { invite: InviteLookup }) {
  const inviter = invite.inviter?.name?.trim();
  const ask = `ask ${inviter ?? "the person who invited you"} for a new one.`;
  // Signed out, /console/ is sign-in, where someone new can also make an account.
  const go = <Button size="lg" variant="outline" className="w-full" render={<a href="/console/" />}>Go to camelRun</Button>;
  switch (invite.status) {
    case "expired":
      return <Ended icon={<Clock />} title="This invite has expired" action={go}>Invite links work for 7 days. To join, {ask}</Ended>;
    case "revoked":
      return (
        <Ended icon={<Ban />} title="This invite link no longer works" action={go}>
          A newer invite replaced it, or {inviter ?? "the person who invited you"} took it back. Look for a newer email, or ask {inviter ? "them" : "for a new one"}{inviter ? " for a new one." : "."}
        </Ended>
      );
    case "accepted":
      return (
        <Ended icon={<CircleCheck />} title="This invite was already used" action={go}>
          Each invite link works once. If you joined with it, go to camelRun to open the team. If not, {ask}
        </Ended>
      );
    default:
      return (
        <Ended icon={<Link2Off />} title="This invite link doesn't work" action={go}>
          It may be missing a part, or it isn't for this site. Open it again from the invite email, or {ask}
        </Ended>
      );
  }
}

