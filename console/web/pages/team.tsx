import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { AlertCircle, CircleCheck, Link2, Loader2, LogOut, RotateCw, ShieldCheck, Trash2, UserMinus, UserPlus, UserRound, Users } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarFallback, initials } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableName, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EmptyState, ErrorAlert, PageHeader } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu, type RowMenuItem } from "@/components/row-menu";
import { SettingsRow, SettingsRows, SettingsSection, SettingsSections } from "@/components/settings-section";
import { CopyLinkButton, InviteDialog } from "@/components/team-invite";
import { api, useApi, type ApiToken, type Me } from "@/lib/api";
import { revealFirstInvalid, revealSoon } from "@/lib/focus";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Link, useSearch } from "@/lib/router";
import {
  inviteExpired, joinWords, listTeams, memberDetail, memberName, namedAfter, plural, removeMember, renameTeam, resendInvite,
  revokeInvite, ROLE_LABELS, setRole, switchTeam, TEAM_NAME_MAX, TEAM_PATH, teamLabel, teamNameError,
  type Invite, type Member, type Team,
} from "@/lib/team";

/** A person's square mark: their initials, as the account menu shows yours. */
function PersonMark({ name }: { name: string }) {
  return (
    <Avatar size="lg" aria-hidden="true">
      <AvatarFallback>{initials(name)}</AvatarFallback>
    </Avatar>
  );
}

/** You first, then admins, then members; each group in the order they joined. */
function byRole(a: Member, b: Member) {
  if (a.you !== b.you) return a.you ? -1 : 1;
  if (a.role !== b.role) return a.role === "admin" ? -1 : 1;
  return Date.parse(a.joinedAt) - Date.parse(b.joinedAt);
}

/** A question before something that takes access away. */
interface Confirming {
  title: string;
  description: ReactNode;
  confirm: string;
  run: () => Promise<void>;
}

// Both tables share fixed column widths (from 640px), so Role sits in the same place in each.
const COLUMN = { table: "sm:table-fixed", role: "w-28", third: "w-40", actions: "w-12 sm:w-40" };

export function TeamPage({ me }: { me: Me }) {
  const [sending, setSending] = useState(false);
  // While an email is on its way, the list asks again every 2 seconds until it says how it went.
  const team = useApi<Team>(TEAM_PATH, sending ? 2000 : undefined);
  const data = team.data;
  useEffect(() => setSending(!!data?.invites.some(invite => invite.emailStatus === "sending")), [data]);

  const search = useSearch();
  const [inviting, setInviting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [confirming, setConfirming] = useState<Confirming>();
  const [removing, setRemoving] = useState<Member>();
  const [peopleError, setPeopleError] = useState<string>();
  const [invitesError, setInvitesError] = useState<string>();
  const [copied, setCopied] = useState<string>();
  // A role change on its way (the server can ask to retry while the team settles): the row says so until it lands.
  const [saving, setSaving] = useState<string[]>([]);
  const [invited, setInvited] = useState<Invite[]>();

  const admin = (data?.you?.role ?? me.team?.role) === "admin";

  // The account menu's Invite people lands here with ?invite=1: open the dialog, then drop the param.
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("invite") === null || !data) return;
    if (admin) setInviting(true);
    params.delete("invite");
    const query = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, [search, data, admin]);

  const name = teamLabel(data?.team.name ?? me.team?.name);
  // A team still named after the person who made it ("Ana", from before teams had names) reads as "Ana Ruiz's team",
  // the way its invites do, and counts as not named yet.
  const namesake = name ? data?.members.find(member => namedAfter(name, member.name) || namedAfter(name, member.email)) : undefined;
  const ownName = namesake ? undefined : name;
  const reload = async () => { await team.reload(); };

  async function attempt(work: () => Promise<unknown>, fail: (message: string) => void) {
    fail("");
    try {
      await work();
      await reload();
    } catch (caught) {
      fail((caught as Error).message);
    }
  }

  async function changeRole(member: Member, role: "admin" | "member") {
    setSaving(current => [...current, member.accountId]);
    await attempt(() => setRole(member.accountId, role), setPeopleError);
    setSaving(current => current.filter(id => id !== member.accountId));
  }

  async function leave() {
    const self = data?.members.find(member => member.you);
    if (!self) return;
    await removeMember(self.accountId);
    // Somewhere to land: another team you're on, else signed out (your next sign-in makes you a team of your own).
    const others = await listTeams().then(result => result.teams.filter(entry => entry.id !== data?.team.id)).catch(() => []);
    if (others.length) {
      await switchTeam(others[0].id).catch(() => undefined);
      location.assign("/console/");
      return;
    }
    await api("/console/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
    location.assign("/console/");
  }

  async function copy(invite: Invite) {
    if (!invite.url) return;
    await navigator.clipboard.writeText(invite.url);
    setCopied(invite.id);
    setTimeout(() => setCopied(current => (current === invite.id ? undefined : current)), 2000);
  }

  const members = [...(data?.members ?? [])].sort(byRole);
  const admins = members.filter(member => member.role === "admin");
  const lastAdmin = admins.length <= 1;
  const solo = members.length <= 1 && (data?.invites.length ?? 0) === 0;
  const invites = [...(data?.invites ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const otherTeams = (me.teamCount ?? 1) > 1;

  function memberMenu(member: Member): RowMenuItem[] {
    if (member.you) {
      const items: RowMenuItem[] = [];
      if (admin) {
        items.push({
          label: "Make me a member",
          description: lastAdmin ? "A team needs at least one admin." : "You'll no longer manage people or billing.",
          icon: <UserRound />,
          disabled: lastAdmin,
          onSelect: () => setConfirming({
            title: "Make yourself a member?",
            description: "You'll no longer be able to manage people or billing. Another admin can make you an admin again.",
            confirm: "Make me a member",
            run: () => changeRole(member, "member"),
          }),
        });
      }
      items.push({
        label: "Leave team",
        description: admin && lastAdmin ? "Make someone else an admin first." : "You lose access right away.",
        icon: <LogOut />,
        destructive: true,
        disabled: admin && lastAdmin,
        onSelect: () => setConfirming({
          title: name ? `Leave ${name}?` : "Leave this team?",
          description: otherTeams
            ? "You'll lose access to its agents, API keys and credit right away and move to your other team. To come back, an admin has to invite you again."
            : "You'll lose access to its agents, API keys and credit right away. You keep your camelRun account: you'll be signed out, and the next time you sign in you'll start a team of your own.",
          confirm: "Leave team",
          run: () => leave().catch(caught => setPeopleError((caught as Error).message)),
        }),
      });
      return items;
    }
    if (!admin) return [];
    return [
      member.role === "member"
        ? {
          label: "Make admin",
          description: "They can manage people and billing.",
          icon: <ShieldCheck />,
          onSelect: () => void changeRole(member, "admin"),
        }
        : {
          label: "Make member",
          description: "They can no longer manage people or billing.",
          icon: <UserRound />,
          onSelect: () => void changeRole(member, "member"),
        },
      {
        label: "Remove from team",
        description: "They lose access to the team right away.",
        icon: <UserMinus />,
        destructive: true,
        onSelect: () => setRemoving(member),
      },
    ];
  }

  function inviteMenu(invite: Invite): RowMenuItem[] {
    const items: RowMenuItem[] = [];
    if (invite.url && !inviteExpired(invite)) {
      items.push({ label: "Copy link", description: "To send it yourself. Only this address can join with it.", icon: <Link2 />, onSelect: () => void copy(invite) });
    }
    items.push(
      {
        label: "Resend invite",
        description: data?.emailEnabled ? "Emails a new link. The old one stops working." : "Makes a new link. The old one stops working.",
        icon: <RotateCw />,
        onSelect: () => void attempt(() => resendInvite(invite.id), setInvitesError),
      },
      {
        label: "Revoke invite",
        description: "The link stops working.",
        icon: <Trash2 />,
        destructive: true,
        onSelect: () => void attempt(() => revokeInvite(invite.id), setInvitesError),
      },
    );
    return items;
  }

  /** The one action a row needs at a glance; the rest wait in its menu. */
  function inviteAction(invite: Invite) {
    if (inviteExpired(invite)) {
      // Without email, resending only makes a new link to copy.
      const label = data?.emailEnabled ? "Resend" : "New link";
      return (
        <Button size="sm" variant="outline" aria-label={`${label} for ${invite.email}`}
          onClick={() => void attempt(() => resendInvite(invite.id), setInvitesError)}>
          {label}
        </Button>
      );
    }
    if (invite.url && (invite.emailStatus === "failed" || invite.emailStatus === "not_configured")) {
      return <CopyLinkButton url={invite.url} label={`Copy invite link for ${invite.email}`} variant="outline" />;
    }
    return null;
  }

  const inviteButton = admin && !solo && (
    <Button onClick={() => setInviting(true)}><UserPlus data-icon="inline-start" />Invite people</Button>
  );

  const nameSection = admin && (
    <SettingsSection title="Name" description="People see it in their invite and in the account menu.">
      <SettingsRows>
        <SettingsRow label="Team name" action>
          {namesake
            ? <span>
                <span className="text-foreground">{possessive(memberName(namesake))} team</span>
                <span className="text-muted-foreground"> · not named yet</span>
              </span>
            : <span className={name ? "text-foreground" : undefined}>{name ?? "No name yet"}</span>}
          <Button variant="outline" onClick={() => setRenaming(true)}>{ownName ? "Rename" : "Name team"}</Button>
        </SettingsRow>
      </SettingsRows>
    </SettingsSection>
  );

  return (
    <>
      <PageHeader
        title="Team"
        info={<>
          <p>Everyone on the team uses the same agents, API keys and credit. Admins also manage people and billing.</p>
          <p>Adding people is free. {data ? `A team can have up to ${data.limits.maxMembers} people.` : null}</p>
        </>}
        description={ownName ? `The people who share ${possessive(ownName)} agents, API keys and credit.` : "The people who share this team's agents, API keys and credit."}
        actions={data && inviteButton}
      />
      {!data ? (
        team.error ? (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>The team didn't load</AlertTitle>
            <AlertDescription>{team.error.message}</AlertDescription>
            <AlertAction><Button size="sm" variant="outline" onClick={() => void team.reload()}>Try again</Button></AlertAction>
          </Alert>
        ) : <TeamSkeleton />
      ) : solo && admin ? (
        <SettingsSections>
          <div className="grid gap-4">
            <ErrorAlert error={peopleError || undefined} title="That didn't work" className="mb-0" />
            <EmptyState
              icon={<Users />}
              title="It's just you so far"
              action={<Button onClick={() => setInviting(true)}><UserPlus data-icon="inline-start" />Invite people</Button>}
            >
              Invite coworkers by email. Adding people is free.
            </EmptyState>
          </div>
          {nameSection}
        </SettingsSections>
      ) : (
        <SettingsSections>
          <SettingsSection
            title="People"
            description={admin
              ? "Admins manage people and billing. Members do everything else, from agents to API keys."
              : `Admins manage people and billing. To invite someone, ask ${admins.length ? joinWords(admins.map(memberName), "or") : "an admin"}.`}
          >
            <ErrorAlert error={peopleError || undefined} title="That didn't work" className="mb-0" />
            <TableFrame>
              <Table className={COLUMN.table}>
                <TableHeader className="hidden sm:table-header-group">
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Name</TableHead>
                    <TableHead className={COLUMN.role}>Role</TableHead>
                    <TableHead numeric className={COLUMN.third}>Joined</TableHead>
                    <TableHead className={COLUMN.actions}><span className="sr-only">Actions</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {members.map(member => {
                    const who = memberName(member);
                    const detail = memberDetail(member);
                    const menu = memberMenu(member);
                    return (
                      <TableRow key={member.accountId} lines={2}>
                        <TableCell className="max-w-0">
                          <span className="flex min-w-0 items-center gap-3">
                            <PersonMark name={who} />
                            <span className="min-w-0">
                              <TableName>
                                {who}
                                {member.you && <span className="text-muted-foreground font-normal"> (you)</span>}
                              </TableName>
                              <span className="text-muted-foreground block truncate text-[13px]/[18px]">
                                {detail}
                                <span className="sm:hidden">{detail && " · "}{saving.includes(member.accountId) ? "Saving" : ROLE_LABELS[member.role]}</span>
                              </span>
                              {/* Joined with another address on the same account: the one the invite went to, whole. */}
                              {member.invitedEmail && (
                                <span className="text-muted-foreground block text-[13px]/[18px] break-words whitespace-normal">Invited as {member.invitedEmail}</span>
                              )}
                            </span>
                          </span>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">
                          {saving.includes(member.accountId)
                            ? <span className="text-muted-foreground inline-flex items-center gap-1.5"><Loader2 aria-hidden="true" className="size-3.5 animate-spin" />Saving</span>
                            : ROLE_LABELS[member.role]}
                        </TableCell>
                        <TableCell numeric className="text-muted-foreground hidden sm:table-cell">{formatDate(Date.parse(member.joinedAt))}</TableCell>
                        <TableCell className={`${COLUMN.actions} text-right`}>
                          {menu.length > 0 && <RowMenu label={`Actions for ${who}`} items={menu} />}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableFrame>
          </SettingsSection>

          {/* Who's been invited is the admins' business: members see the people on the team. */}
          {admin && invites.length > 0 && (
            <SettingsSection
              title="Invites"
              description={data.emailEnabled
                ? "Each link works once, for 7\u00a0days, and only for the address it was sent to."
                : "Email isn't set up on this server, so copy each link and send it yourself. Each works once, for 7\u00a0days, and only for its address."}
            >
              <ErrorAlert error={invitesError || undefined} title="That didn't work" className="mb-0" />
              {invited && (
                <Alert role="status" className="mb-0">
                  <CircleCheck />
                  <AlertTitle>Invited {plural(invited.length, "person", "people")}</AlertTitle>
                  <AlertDescription>
                    {data.emailEnabled ? "They'll get an email with a link to join." : "Copy each link and send it to its person."}
                  </AlertDescription>
                  <AlertAction><Button size="sm" variant="ghost" onClick={() => setInvited(undefined)}>Dismiss</Button></AlertAction>
                </Alert>
              )}
              <TableFrame data-slot="invites">
                <Table className={COLUMN.table}>
                  <TableHeader className="hidden sm:table-header-group">
                    <TableRow className="hover:bg-transparent">
                      <TableHead>Email</TableHead>
                      <TableHead className={COLUMN.role}>Role</TableHead>
                      <TableHead className={COLUMN.third}>Status</TableHead>
                      <TableHead className={COLUMN.actions}><span className="sr-only">Actions</span></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {invites.map(invite => {
                      const action = inviteAction(invite);
                      const state = copied === invite.id
                        ? <span className="text-foreground text-[13px]/5 whitespace-nowrap" role="status">Link copied</span>
                        : <InviteState invite={invite} />;
                      return (
                        <TableRow key={invite.id} lines={2} data-invite={invite.email}>
                          <TableCell className="max-w-0">
                            <TableName>{invite.email}</TableName>
                            <span className="text-muted-foreground block truncate text-[13px]/[18px]">
                              <span className="sm:hidden">{ROLE_LABELS[invite.role]} · </span>
                              <span className="max-sm:hidden">
                                Invited by {invite.invitedBy.accountId === data.you?.accountId ? "you" : invite.invitedBy.name ?? "an admin"} ·{" "}
                              </span>
                              <RelativeTime value={Date.parse(invite.createdAt)} />
                            </span>
                            <span className="mt-1 block sm:hidden">{state}</span>
                          </TableCell>
                          <TableCell className="hidden sm:table-cell">{ROLE_LABELS[invite.role]}</TableCell>
                          <TableCell className="hidden sm:table-cell">{state}</TableCell>
                          <TableCell className="w-px text-right sm:w-40">
                            <span className="flex items-center justify-end gap-1">
                              {action}
                              <RowMenu label={`Actions for the invite to ${invite.email}`} items={inviteMenu(invite)} />
                            </span>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableFrame>
            </SettingsSection>
          )}

          {nameSection}
        </SettingsSections>
      )}

      {inviting && data && (
        <InviteDialog
          team={data}
          onChanged={reload}
          onClose={sent => {
            setInviting(false);
            // Say so, and show where the new invites went: their rows, each saying how its email is doing.
            if (sent?.length) {
              setInvited(sent);
              revealSoon(() => document.querySelector<HTMLElement>(`[data-invite="${CSS.escape(sent[0].email)}"]`), "center");
            }
          }}
        />
      )}
      {renaming && data && (
        <RenameDialog current={ownName ?? ""} onClose={() => setRenaming(false)} onSaved={reload} />
      )}
      {removing && (
        <RemoveDialog
          member={removing}
          teamName={name}
          onClose={() => setRemoving(undefined)}
          onRemove={revokeKeys => attempt(() => removeMember(removing.accountId, { revokeKeys }), setPeopleError)}
        />
      )}
      <AlertDialog open={!!confirming} onOpenChange={open => { if (!open) setConfirming(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirming?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirming?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void confirming?.run()}>{confirming?.confirm}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

const LINK = "text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** "Northwind's", "Atlas'". */
const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

/** How an invite is doing: its email's progress, or that it expired. Only a failed email needs you. */
function InviteState({ invite }: { invite: Invite }) {
  const muted = "text-muted-foreground text-[13px]/5 whitespace-nowrap";
  if (inviteExpired(invite)) return <span className={muted}>Expired</span>;
  switch (invite.emailStatus) {
    case "sending":
      return <span className={`${muted} inline-flex items-center gap-1.5`}><Loader2 aria-hidden="true" className="size-3.5 animate-spin" />Sending</span>;
    case "sent":
      return <span className={muted}>Emailed</span>;
    case "not_configured":
      return <span className={muted}>Not emailed</span>;
    case "failed":
      return (
        <Tooltip>
          <TooltipTrigger delay={150} render={<span tabIndex={0} />} className="focus-visible:ring-ring focus-visible:ring-offset-background inline-flex cursor-default outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
            {/* As quiet as the other states, in red: a square like a status dot, then the words. */}
            <span className="text-destructive inline-flex items-center gap-1.5 text-[13px]/5 whitespace-nowrap">
              <span aria-hidden="true" className="size-1.5 bg-current" />Email failed
            </span>
          </TooltipTrigger>
          <TooltipContent side="top">The email didn't reach them. Copy the link and send it yourself, or resend it from the menu.</TooltipContent>
        </Tooltip>
      );
  }
}

/**
 * Removing someone. Keys they made stay with the team unless you delete them too; that choice shows only when they
 * made some, named, so you know what would stop working.
 */
function RemoveDialog({ member, teamName, onClose, onRemove }: {
  member: Member;
  teamName: string | undefined;
  onClose: () => void;
  onRemove: (revokeKeys: boolean) => Promise<void>;
}) {
  const who = memberName(member);
  const first = who.split(/\s+/)[0];
  const tokens = useApi<{ tokens: ApiToken[] }>("/v2/tokens");
  const theirs = (tokens.data?.tokens ?? []).filter(token => token.createdBy?.accountId === member.accountId);
  const [revokeKeys, setRevokeKeys] = useState(false);
  const shown = theirs.slice(0, theirs.length > 3 ? 2 : 3);
  const more = theirs.length - shown.length;
  const named = (
    <>
      {shown.map((token, index) => (
        <span key={token.id}>
          {index > 0 && (index === shown.length - 1 && !more ? " and " : ", ")}
          <span className="text-foreground font-medium">{token.name}</span>
        </span>
      ))}
      {more > 0 && ` and ${more} more`}
    </>
  );
  const one = theirs.length === 1;

  return (
    <AlertDialog open onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {who}?</AlertDialogTitle>
          <AlertDialogDescription>
            {who} loses access to {teamName ? possessive(teamName) : "the team's"} agents, API keys and credit right away.
            Agents and everything else they made stay with the team.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {theirs.length > 0 && (
          <label className="flex cursor-pointer items-start gap-2.5">
            <Checkbox className="mt-0.5" checked={revokeKeys} onCheckedChange={on => setRevokeKeys(on)} />
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="text-[13px]/5 font-medium">Also delete the {plural(theirs.length, "API key")} {first} made</span>
              {/* Both outcomes share one cell, so ticking the box swaps the words without moving the dialog. */}
              <span className="text-muted-foreground grid text-[13px]/5 text-pretty">
                <span className={cn("col-start-1 row-start-1", revokeKeys && "invisible")}>
                  {one ? "The key" : "The keys"} {named} {one ? "keeps" : "keep"} working for anyone who has a copy, {first} included.
                  To lock {first} out without breaking anything, use Rotate key on <Link to="settings/api-keys" className={LINK}>API keys</Link> to
                  replace {one ? "it" : "them"}.
                </span>
                <span className={cn("col-start-1 row-start-1", !revokeKeys && "invisible")}>
                  {one ? "The key" : "The keys"} {named} {one ? "stops" : "stop"} working, and so does anything that uses {one ? "it" : "them"}.
                </span>
              </span>
            </span>
          </label>
        )}
        {tokens.error && (
          <p className="text-muted-foreground text-[13px]/5 text-pretty">
            Couldn't check which API keys {first} made. After removing them, review the keys on <Link to="settings/api-keys" className={LINK}>API keys</Link>.
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => { void onRemove(revokeKeys); onClose(); }}>
            {revokeKeys ? "Remove and delete keys" : "Remove"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function TeamSkeleton() {
  return (
    <div className="grid gap-3">
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-44 w-full" />
    </div>
  );
}

function RenameDialog({ current, onClose, onSaved }: { current: string; onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(current);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string>();
  const error = refused ?? (checked ? teamNameError(name) : undefined);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    setChecked(true);
    setRefused(undefined);
    if (teamNameError(name)) {
      revealFirstInvalid(form);
      return;
    }
    if (name.trim() === current) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      await renameTeam(name.trim());
      await onSaved();
      onClose();
    } catch (caught) {
      setRefused((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <form onSubmit={save} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{current ? "Rename team" : "Name your team"}</DialogTitle>
            <DialogDescription>Everyone on the team sees this name, and so do the people you invite.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="team-name">Team name</Label>
            <Input
              id="team-name"
              autoFocus
              autoComplete="organization"
              placeholder="Your company or group"
              maxLength={TEAM_NAME_MAX + 20}
              value={name}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "team-name-error" : undefined}
              onChange={event => { setName(event.target.value); setRefused(undefined); }}
            />
            {error && <p id="team-name-error" role="alert" className="text-destructive text-xs/4">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy && <Loader2 className="animate-spin" />}Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
