import { useEffect, useState, type ReactNode } from "react";
import { Ban, CircleCheck, Clock, Github, Link2Off, Loader2, TriangleAlert } from "lucide-react";
import type { ApiError } from "@/lib/api";
import { Avatar, AvatarFallback, initials } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { PixelButton } from "@/components/ui/pixel-button";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { AuthLayout } from "@/components/auth-layout";
import { GoogleMark } from "@/components/brand";
import { ErrorAlert } from "@/components/common";
import { api, useApi } from "@/lib/api";
import { acceptInvite, expiryLabel, joinedPath, namedAfter, type InviteLookup, type Role } from "@/lib/team";
import { signInError } from "@/pages/sign-in";
import { PasswordForm, SignUpForm } from "@/pages/password-sign-in";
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
      <Lead mark={<span className="bg-card text-muted-foreground flex size-12 items-center justify-center border [&_svg]:size-5">{icon}</span>} title={title}>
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

/** Accepting can fail because the invite ended meanwhile (the page then says how), or because there's no room. */
function joinError(caught: unknown, team: string, inviter: string | undefined): { ended: boolean; title?: string; message: string } {
  const error = caught as ApiError;
  switch (error.code) {
    case "team_invite_expired":
    case "team_invite_revoked":
    case "team_invite_used":
    case "team_invite_not_found":
      return { ended: true, message: error.message };
    case "team_full":
      return { ended: false, title: `${team} is full`, message: `It has as many people as a team can have. Ask ${inviter ?? "the person who invited you"} to make room, then try again.` };
    case "team_membership_limit":
      return { ended: false, title: "You're on too many teams", message: "You're on as many teams as one person can be. Leave one from its Team page, then try again." };
    default:
      return { ended: false, message: error.message };
  }
}

/**
 * An invite link, `/console/invite/<token>`: for some people the first camelRun page they ever see. It says who invited
 * them to which team, then offers one way in: sign up or sign in (signed out), Join (signed in), or Open (already on
 * the team). A link that no longer works says why and what to do.
 */
export function InvitePage({ token }: { token: string }) {
  const lookup = useApi<InviteLookup>(`/console/auth/invites/${encodeURIComponent(token)}`);
  // A server with teams off has no invites to find: the link just doesn't work.
  const invite = lookup.data ?? (lookup.error?.status === 404 ? { status: "not_found" as const } : undefined);
  const recheck = () => void lookup.reload();
  useEffect(() => {
    document.title = invite?.status === "valid" && invite.team?.name ? `Join ${teamTitle(invite)} · camelRun` : "Team invite · camelRun";
  }, [invite]);

  return (
    <AuthLayout>
      {!invite ? (
        lookup.error ? (
          <Ended
            icon={<TriangleAlert />}
            title="This invite didn't load"
            action={<Button size="lg" variant="outline" className="w-full" onClick={() => void lookup.reload()}>Try again</Button>}
          >
            {lookup.error.message}
          </Ended>
        ) : <LoadingInvite />
      ) : invite.status === "valid" && invite.alreadyMember ? (
        <AlreadyMember invite={invite} token={token} onEnded={recheck} />
      ) : invite.status === "valid" && invite.signedIn ? (
        <JoinSignedIn invite={invite} token={token} onEnded={recheck} />
      ) : invite.status === "valid" ? (
        <JoinSignedOut invite={invite} token={token} />
      ) : (
        <InviteEnded invite={invite} />
      )}
    </AuthLayout>
  );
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

/** The small print under the choices: which address the invite went to, and how long the link works. */
function Fine({ invite }: { invite: InviteLookup }) {
  const parts = [invite.email && `Sent to ${invite.email}`, invite.expiresAt && expiryLabel(invite.expiresAt)].filter(Boolean);
  if (!parts.length) return null;
  return <p className="text-muted-foreground text-center text-xs/4 text-balance">{parts.join(" · ")}</p>;
}

async function signOutAndReturn() {
  await api("/console/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
  location.reload();
}

/**
 * Who you're signed in as, in a quiet card. When the invite went to another address, it says so, and the page offers
 * that address as an equal way in.
 */
function SignedInCard({ invite, warn }: { invite: InviteLookup; warn: boolean }) {
  const person = invite.signedIn!;
  const name = person.name?.trim() || person.email || "You";
  const [busy, setBusy] = useState(false);
  return (
    <div className={cn("bg-card grid gap-3 border p-3", warn && "border-l-foreground border-l-3")}>
      <div className="flex min-w-0 items-center gap-3">
        <Avatar size="lg" aria-hidden="true"><AvatarFallback>{initials(name)}</AvatarFallback></Avatar>
        <div className="min-w-0 flex-1 text-left">
          <p className="text-muted-foreground text-xs/4">Signed in as</p>
          <p className="truncate text-[13px]/5 font-medium">{person.email ?? name}</p>
        </div>
        {!warn && (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => { setBusy(true); void signOutAndReturn(); }}
            className="text-muted-foreground hover:text-foreground shrink-0"
          >
            {busy && <Loader2 className="animate-spin" />}Switch account
          </Button>
        )}
      </div>
      {warn && (
        <p className="text-[13px]/5 text-pretty">
          This invite was sent to <span className="font-medium">{invite.email}</span>.
        </p>
      )}
    </div>
  );
}

function JoinSignedIn({ invite, token, onEnded }: { invite: InviteLookup; token: string; onEnded: () => void }) {
  const team = teamTitle(invite);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<{ title?: string; message: string }>();
  const signedInEmail = invite.signedIn?.email?.toLowerCase();
  const other = !!invite.email && !!signedInEmail && signedInEmail !== invite.email.toLowerCase();

  async function join() {
    // A retry keeps the last error (and its Try again button) on screen until there's a new answer.
    setBusy(true);
    try {
      const { team: joined } = await acceptInvite(token);
      location.assign(joinedPath(joined.id));
    } catch (caught) {
      const failed = joinError(caught, team, invite.inviter?.name?.trim() || undefined);
      if (failed.ended) onEnded();
      else setError(failed);
      setBusy(false);
    }
  }
  const switchAccount = () => { setLeaving(true); void signOutAndReturn(); };

  return (
    <div className="flex flex-col gap-6">
      <Lead title={`Join ${team}`}>
        <p>{invitedLine(invite)}</p>
      </Lead>
      <ErrorAlert error={error?.message} title={error?.title ?? "You didn't join yet"} className="mb-0" />
      <SignedInCard invite={invite} warn={other} />
      {error ? (
        // Joining didn't work (the team is full, or you're on too many): the way on is to try again once it's fixed.
        <Button size="lg" variant="outline" className="w-full" disabled={busy} onClick={() => void join()}>
          {busy && <Loader2 className="animate-spin" />}Try again
        </Button>
      ) : other ? (
        // Invited at one address, signed in with another: the invited address is what the admin meant, so it leads;
        // joining as you are works too.
        <div className="grid gap-3">
          <Button size="lg" className="w-full min-w-0" disabled={busy || leaving} onClick={switchAccount}>
            {leaving && <Loader2 className="animate-spin" />}
            <span className="truncate">Switch to {invite.email}</span>
          </Button>
          <Button size="lg" variant="outline" className="w-full min-w-0" disabled={busy || leaving} onClick={() => void join()}>
            {busy && <Loader2 className="animate-spin" />}
            <span className="truncate">Join as {invite.signedIn?.email}</span>
          </Button>
          <p className="text-muted-foreground text-center text-xs/4 text-balance">
            Either account can join. Switching signs you out, so you can sign in or create an account as {invite.email}.
          </p>
        </div>
      ) : (
        <div className="grid gap-3">
          <PixelButton size="hero" className="w-full" onClick={() => void join()} disabled={busy || leaving} loading={busy}>
            {team.length <= 24 ? `Join ${team}` : "Join the team"}
          </PixelButton>
          <p className="text-muted-foreground text-center text-xs/4 text-balance">Your own agents and credit stay as they are.</p>
        </div>
      )}
    </div>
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
      // You're on the team already: accepting switches this browser to it and changes nothing else.
      await acceptInvite(token);
      location.assign("/console/");
    } catch (caught) {
      const failed = joinError(caught, team, invite.inviter?.name?.trim() || undefined);
      if (failed.ended) onEnded();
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

type Mode = "signup" | "signin";

function JoinSignedOut({ invite, token }: { invite: InviteLookup; token: string }) {
  const team = teamTitle(invite);
  const methods = useApi<Methods>("/console/auth/methods");
  const [mode, setMode] = useState<Mode>("signup");
  const [emailOpen, setEmailOpen] = useState(false);
  const [busy, setBusy] = useState<"github" | "google">();
  const [error, setError] = useState(() => signInError(new URLSearchParams(location.search).get("error") ?? "", { email: true }));
  const m = methods.data;
  const providers = !!(m?.github || m?.google);
  // Email alone needs no button to open it.
  const showEmail = !!m?.password && (emailOpen || !providers);

  async function oauth(provider: "github" | "google") {
    setBusy(provider);
    setError("");
    try {
      const { url } = await api<{ url: string }>(`/console/auth/${provider}`, { method: "POST", body: { teamInvite: token } });
      location.assign(url);
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(undefined);
    }
  }

  // Signed in by email with the invite in hand, the server has accepted it and says where to go: the team, or back to
  // this page when the invite couldn't be used (it then says why). A server that says neither gets it accepted here.
  async function finish(result: { next?: string }) {
    if (result.next?.startsWith("/console/?joined=") || result.next?.startsWith("/console/invite/")) {
      location.assign(result.next);
      return;
    }
    const { team: joined } = await acceptInvite(token);
    location.assign(joinedPath(joined.id));
  }

  return (
    <div className="flex flex-col gap-6">
      <Lead title={`Join ${team} on camelRun`}>
        <p>{invitedLine(invite)}</p>
      </Lead>

      <ErrorAlert error={error || undefined} title="Sign-in didn't finish" className="mb-0" />

      {!m ? (
        <div className="grid gap-3"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>
      ) : (
        <div className="flex flex-col gap-3">
          {m.github && (
            <PixelButton size="hero" variant={emailOpen ? "secondary" : "primary"} className="w-full" disabled={!!busy} loading={busy === "github"} onClick={() => void oauth("github")}>
              {busy !== "github" && <Github className="size-3.5" aria-hidden="true" />}
              Join with GitHub
            </PixelButton>
          )}
          {m.google && (
            <PixelButton size="hero" variant={emailOpen ? "secondary" : "primary"} className="w-full" disabled={!!busy} loading={busy === "google"} onClick={() => void oauth("google")}>
              {busy !== "google" && <GoogleMark className="size-3.5" />}
              Join with Google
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
                  {mode === "signup" && m.signup !== false ? (
                    <SignUpForm
                      onSignedIn={() => undefined}
                      finish={finish}
                      defaultEmail={invite.email}
                      teamInvite={token}
                      turnstileSiteKey={m.turnstile_site_key}
                      submitLabel="Create account and join"
                      focusOnOpen={emailOpen}
                    />
                  ) : (
                    <PasswordForm
                      onSignedIn={() => undefined}
                      finish={finish}
                      defaultEmail={invite.email}
                      teamInvite={token}
                      turnstileSiteKey={m.turnstile_site_key}
                      submitLabel="Sign in and join"
                      focusOnOpen={emailOpen}
                    />
                  )}
                  {m.signup !== false && (
                    <p className="text-muted-foreground text-center text-sm">
                      {mode === "signup" ? "Have a camelRun account? " : "New to camelRun? "}
                      <button type="button" className={cn(LINK, "cursor-pointer")} onClick={() => setMode(mode === "signup" ? "signin" : "signup")}>
                        {mode === "signup" ? "Sign in" : "Create an account"}
                      </button>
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

