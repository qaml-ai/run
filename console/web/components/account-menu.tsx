import { useState } from "react";
import { ChevronsUpDown, Eye, EyeOff, Loader2, LogOut, Rocket, Settings, SquareTerminal, UserPlus } from "lucide-react";
import { Avatar, AvatarFallback, initials } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useMcpConnect } from "@/components/mcp-connect";
import { AccountMark, accountDetail, accountName } from "@/components/signed-in-as";
import { api, type Me } from "@/lib/api";
import { stopOnboardingEvents } from "@/lib/onboarding-events";
import { setPreview, usePreviewOptedOut } from "@/lib/preview";
import { SETTINGS_ITEM } from "@/lib/nav";
import { navigate } from "@/lib/router";
import { isAdmin, listTeams, namedAfter, plural, ROLE_LABELS, switchTeam, teamLabel, teamsOn, type TeamSummary } from "@/lib/team";

async function signOut() {
  await api("/console/auth/logout", { method: "POST", body: {} });
  location.assign("/console/");
}

/** A team's square mark in the menu: its initials, the size of a menu icon, in ink so it never reads as a person. */
function TeamMark({ name }: { name: string }) {
  return (
    <Avatar size="sm" aria-hidden="true" className="bg-foreground text-background border-foreground">
      <AvatarFallback>{initials(name)}</AvatarFallback>
    </Avatar>
  );
}

const teamName = (name: string | undefined) => teamLabel(name) ?? "Unnamed team";

/**
 * The sidebar's account button: mark, name, chevron. Its menu holds Settings, Invite people (admins), the Get started
 * guide, the steps to add camelRun to a coding tool (the corner card's, there for good once the card has gone) and Sign out. The team you're in shows under your name whenever it has a name of its own (not just yours,
 * as teams from before names were), so you always know whose agents you're looking at. Someone on more than one team
 * also gets the list of their teams in the menu, to switch between; with one team, there's no list.
 */
export function AccountMenu({ me, preview }: { me: Me; preview?: boolean }) {
  const name = accountName(me);
  const detail = accountDetail(me);
  const several = teamsOn(me) && (me.teamCount ?? 1) > 1;
  const label = teamLabel(me.team?.name);
  const teamLine = several ? teamName(me.team?.name) : label && !namedAfter(label, name) && !namedAfter(label, me.email) ? label : undefined;
  const current = me.team?.id ?? me.tenantId;
  const [teams, setTeams] = useState<TeamSummary[]>();
  const [loadError, setLoadError] = useState<string>();
  const [switching, setSwitching] = useState<string>();
  const [switchError, setSwitchError] = useState<string>();
  const connect = useMcpConnect();
  const optedOut = usePreviewOptedOut();

  function opened(open: boolean) {
    if (!open || !several) return;
    setLoadError(undefined);
    listTeams()
      .then(result => setTeams(result.teams))
      .catch(caught => setLoadError((caught as Error).message));
  }

  async function choose(teamId: string) {
    if (teamId === current || switching) return;
    setSwitching(teamId);
    setSwitchError(undefined);
    try {
      // The switch replaces the session cookie: this page's onboarding events belong to the team it was in.
      stopOnboardingEvents();
      await switchTeam(teamId);
      // Everything on screen belongs to the team you were in: start the console over in the new one.
      location.assign("/console/");
    } catch (caught) {
      setSwitchError((caught as Error).message);
      setSwitching(undefined);
    }
  }

  // Until the list loads, the team you're in stands for it, with a line for each of the others.
  const shown: TeamSummary[] = teams ?? (me.team ? [{ id: me.team.id, name: me.team.name, role: me.team.role, memberCount: 0, active: true }] : []);

  return (
    <DropdownMenu onOpenChange={opened}>
      <DropdownMenuTrigger className="hover:bg-muted data-[popup-open]:bg-muted focus-visible:ring-ring flex min-h-10 w-full cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
        <AccountMark name={name} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px]/5 font-medium">{name}</span>
          {teamLine && <span className="text-muted-foreground block truncate text-xs/4">{teamLine}</span>}
        </span>
        <ChevronsUpDown aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-[var(--anchor-width,13.5rem)] min-w-60">
        <div className="px-2.5 pt-2 pb-2.5">
          <p className="truncate text-[13px] font-medium">{name}</p>
          {detail && <p className="text-muted-foreground mt-0.5 truncate text-xs">{detail}</p>}
        </div>
        {several && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Teams</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={current} onValueChange={value => void choose(value as string)}>
                {shown.map(team => (
                  <DropdownMenuRadioItem key={team.id} value={team.id} closeOnClick={false} className="py-1.5">
                    <TeamMark name={teamName(team.name)} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{teamName(team.name)}</span>
                      {team.memberCount > 0 && (
                        <span className="text-muted-foreground truncate text-xs/4">
                          {ROLE_LABELS[team.role]} · {team.memberCount === 1 ? "Just you" : plural(team.memberCount, "person", "people")}
                        </span>
                      )}
                    </span>
                    {switching === team.id && <Loader2 aria-label="Switching" className="text-muted-foreground size-3.5 animate-spin" />}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {!teams && !loadError && Array.from({ length: Math.max(0, (me.teamCount ?? 1) - shown.length) }, (_, index) => (
                <div key={index} className="flex h-11 items-center gap-2.5 px-2.5" aria-hidden="true">
                  <Skeleton className="size-5" />
                  <Skeleton className="h-3.5 w-28" />
                </div>
              ))}
              {(loadError || switchError) && (
                <p role="alert" className="text-muted-foreground px-2.5 py-1.5 text-xs/4">
                  {switchError ? `Couldn't switch teams. ${switchError}` : `Couldn't list your teams. ${loadError}`}
                </p>
              )}
            </DropdownMenuGroup>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate(SETTINGS_ITEM.to)}>
          <Settings aria-hidden="true" />
          Settings
        </DropdownMenuItem>
        {teamsOn(me) && isAdmin(me) && (
          <DropdownMenuItem onClick={() => navigate("settings/team?invite=1")}>
            <UserPlus aria-hidden="true" />
            Invite people
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => navigate("start")}>
          <Rocket aria-hidden="true" />
          Get started guide
        </DropdownMenuItem>
        {connect && (
          <DropdownMenuItem onClick={() => connect.open()}>
            <SquareTerminal aria-hidden="true" />
            Add to your coding tool
          </DropdownMenuItem>
        )}
        {preview ? (
          <DropdownMenuItem onClick={() => setPreview(false)}>
            <EyeOff aria-hidden="true" />
            Turn off the preview
          </DropdownMenuItem>
        ) : optedOut && (
          <DropdownMenuItem onClick={() => setPreview(true)}>
            <Eye aria-hidden="true" />
            Turn on the preview
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => void signOut()}>
          <LogOut aria-hidden="true" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
