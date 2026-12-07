import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Loader2, LogOut, Pencil, RotateCw, ShieldCheck, Trash2, UserMinus, UserPlus, UserRound, Users } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Avatar, AvatarFallback, initials } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableName, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EmptyState, ErrorAlert, PageHeader } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu, type RowMenuItem } from "@/components/row-menu";
import { SettingsSection, SettingsSections } from "@/components/settings-section";
import { StatusBadge } from "@/components/status";
import { CopyLinkButton, InviteDialog } from "@/components/team-invite";
import { api, useApi, type Me } from "@/lib/api";
import { revealFirstInvalid, revealSoon } from "@/lib/focus";
import { formatDate } from "@/lib/format";
import { useSearch } from "@/lib/router";
import {
  inviteExpired, joinWords, listTeams, memberDetail, memberName, removeMember, renameTeam, resendInvite, revokeInvite,
  ROLE_LABELS, setRole, switchTeam, TEAM_NAME_MAX, TEAM_PATH, teamLabel, teamNameError,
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
  const [peopleError, setPeopleError] = useState<string>();
  const [invitesError, setInvitesError] = useState<string>();

  const admin = data?.you.role === "admin";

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

  const members = [...(data?.members ?? [])].sort(byRole);
  const admins = members.filter(member => member.role === "admin");
  const lastAdmin = admins.length <= 1;
  const solo = members.length <= 1 && (data?.invites.length ?? 0) === 0;
  const invites = [...(data?.invites ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  function memberMenu(member: Member): RowMenuItem[] {
    const who = memberName(member);
    if (member.you) {
      const items: RowMenuItem[] = [];
      if (admin) {
        items.push({
          label: "Make me a member",
          description: lastAdmin ? "A team needs at least one admin." : "You'll no longer invite people or manage billing.",
          icon: <UserRound />,
          disabled: lastAdmin,
          onSelect: () => setConfirming({
            title: "Make yourself a member?",
            description: "You'll no longer be able to invite people or manage billing. Another admin can make you an admin again.",
            confirm: "Make me a member",
            run: () => attempt(() => setRole(member.accountId, "member"), setPeopleError),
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
          description: (me.teamCount ?? 1) > 1
            ? "You'll lose access to its agents, API keys and credit right away. To come back, an admin has to invite you again."
            : "You'll lose access to its agents, API keys and credit right away. It's your only team, so next time you sign in you'll get a team of your own.",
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
          description: "They can invite people and manage billing.",
          icon: <ShieldCheck />,
          onSelect: () => void attempt(() => setRole(member.accountId, "admin"), setPeopleError),
        }
        : {
          label: "Make member",
          description: "They can no longer invite people or manage billing.",
          icon: <UserRound />,
          onSelect: () => void attempt(() => setRole(member.accountId, "member"), setPeopleError),
        },
      {
        label: "Remove from team",
        description: "They lose access right away.",
        icon: <UserMinus />,
        destructive: true,
        onSelect: () => setConfirming({
          title: `Remove ${who}?`,
          description: `${who} loses access to ${name ?? "the team"}'s agents, API keys and credit right away. API keys they made stay with the team and keep working.`,
          confirm: "Remove",
          run: () => attempt(() => removeMember(member.accountId), setPeopleError),
        }),
      },
    ];
  }

  function inviteMenu(invite: Invite): RowMenuItem[] {
    return [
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
    ];
  }

  const inviteButton = admin && !solo && (
    <Button onClick={() => setInviting(true)}><UserPlus data-icon="inline-start" />Invite people</Button>
  );
  const renameButton = admin && (
    <Button variant="outline" onClick={() => setRenaming(true)}>
      <Pencil data-icon="inline-start" />{name ? "Rename team" : "Name team"}
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Team"
        info={<>
          <p>Everyone on the team uses the same agents, API keys and credit. Admins also invite people and manage billing.</p>
          <p>Adding people is free.</p>
        </>}
        description={name ? `The people who share ${possessive(name)} agents, API keys and credit.` : "The people who share this team's agents, API keys and credit."}
        actions={data && (inviteButton || renameButton) && <>{renameButton}{inviteButton}</>}
      />
      <ErrorAlert error={team.error} title="The team didn't load" />
      {!data ? (
        team.error ? <Button variant="outline" onClick={() => void team.reload()}>Try again</Button> : <TeamSkeleton />
      ) : solo && admin ? (
        <>
          <ErrorAlert error={peopleError} title="That didn't work" />
          <EmptyState
            icon={<Users />}
            title="It's just you so far"
            action={<Button onClick={() => setInviting(true)}><UserPlus data-icon="inline-start" />Invite people</Button>}
          >
            Invite coworkers to work with this team's agents, API keys and credit. Adding people is free.
          </EmptyState>
        </>
      ) : (
        <SettingsSections>
          <SettingsSection
            title="People"
            description={admin
              ? "Admins manage people and billing. Members use everything else."
              : `Admins manage people and billing. To invite someone, ask ${admins.length ? joinWords(admins.map(memberName), "or") : "an admin"}.`}
          >
            <ErrorAlert error={peopleError || undefined} title="That didn't work" className="mb-0" />
            <TableFrame>
              <Table>
                <TableHeader className="hidden sm:table-header-group">
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Name</TableHead>
                    <TableHead className="w-32">Role</TableHead>
                    <TableHead numeric className="w-32">Joined</TableHead>
                    <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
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
                                <span className="sm:hidden">{detail && " · "}{ROLE_LABELS[member.role]}</span>
                              </span>
                            </span>
                          </span>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">{ROLE_LABELS[member.role]}</TableCell>
                        <TableCell numeric className="text-muted-foreground hidden sm:table-cell">{formatDate(Date.parse(member.joinedAt))}</TableCell>
                        <TableCell className="w-12 text-right">
                          {menu.length > 0 && <RowMenu label={`Actions for ${who}`} items={menu} />}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableFrame>
          </SettingsSection>

          {invites.length > 0 && (
            <SettingsSection
              title="Invites"
              description={!admin
                ? "People who've been invited and haven't joined yet."
                : data.emailEnabled
                  ? "Each link works once, for 7 days. Copy one to send it yourself."
                  : "Email isn't set up here, so copy each link and send it yourself. Each link works once, for 7 days."}
            >
              <ErrorAlert error={invitesError || undefined} title="That didn't work" className="mb-0" />
              <TableFrame data-slot="invites">
                <Table>
                  <TableHeader className="hidden sm:table-header-group">
                    <TableRow className="hover:bg-transparent">
                      <TableHead>Email</TableHead>
                      <TableHead className="w-32">Role</TableHead>
                      <TableHead className="w-36">Status</TableHead>
                      {admin && <TableHead className="w-44"><span className="sr-only">Actions</span></TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {invites.map(invite => {
                      const expired = inviteExpired(invite);
                      return (
                        <TableRow key={invite.id} lines={2} data-invite={invite.email}>
                          <TableCell className="max-w-0">
                            <TableName>{invite.email}</TableName>
                            <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-[13px]/[18px]">
                              <span className="truncate">Invited by {invite.invitedBy.name ?? "an admin"}</span>
                              <span aria-hidden="true">·</span>
                              <RelativeTime value={Date.parse(invite.createdAt)} />
                              <span className="truncate sm:hidden">· {ROLE_LABELS[invite.role]}</span>
                            </span>
                            <span className="mt-1 block sm:hidden"><InviteState invite={invite} admin={admin} /></span>
                          </TableCell>
                          <TableCell className="hidden sm:table-cell">{ROLE_LABELS[invite.role]}</TableCell>
                          <TableCell className="hidden sm:table-cell"><InviteState invite={invite} admin={admin} /></TableCell>
                          {admin && (
                            <TableCell className="text-right">
                              <span className="flex items-center justify-end gap-1">
                                {invite.url && !expired && (
                                  <CopyLinkButton url={invite.url} label={`Copy invite link for ${invite.email}`} compact />
                                )}
                                <RowMenu label={`Actions for the invite to ${invite.email}`} items={inviteMenu(invite)} />
                              </span>
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableFrame>
            </SettingsSection>
          )}
        </SettingsSections>
      )}

      {inviting && data && (
        <InviteDialog
          team={data}
          onChanged={reload}
          onClose={invited => {
            setInviting(false);
            // Show where the new invites went: their rows, each saying how its email is doing.
            if (invited?.length) revealSoon(() => document.querySelector<HTMLElement>(`[data-invite="${CSS.escape(invited[0].email)}"]`), "center");
          }}
        />
      )}
      {renaming && data && (
        <RenameDialog current={name ?? ""} onClose={() => setRenaming(false)} onSaved={reload} />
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

/** "Northwind's", "Atlas'". */
const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

/** How an invite is doing: its email's progress, or that it expired. Only a failed email needs you. */
function InviteState({ invite, admin }: { invite: Invite; admin: boolean }) {
  const muted = "text-muted-foreground text-[13px]/5 whitespace-nowrap";
  if (inviteExpired(invite)) return <span className={muted}>Expired</span>;
  if (!admin) return <span className={muted}>Invited</span>;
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
            <StatusBadge tone="destructive">Email failed</StatusBadge>
          </TooltipTrigger>
          <TooltipContent side="top">The email didn't reach them. Resend it, or copy the link and send it yourself.</TooltipContent>
        </Tooltip>
      );
  }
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
              placeholder="Acme"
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
