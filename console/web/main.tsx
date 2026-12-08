import { lazy, StrictMode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CircleCheck, Loader2, LogOut } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { RunLogo } from "@/components/ui/logo";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MobileTopBar, NavSheet, SidebarContent, type SidebarProps } from "@/components/app-sidebar";
import { AutoTopUpAlert } from "@/components/auto-top-up";
import { BalanceAlert, balanceNoticeShows } from "@/components/billing-banner";
import { V1MigrationBanner } from "@/components/v1-migration";
import { ErrorAlert, PageErrorBoundary } from "@/components/common";
import { IntegrationsHeader } from "@/components/console-nav";
import { NavigationPrompt } from "@/components/navigation-prompt";
import { NotFound } from "@/components/not-found";
import { api, useApi, type Billing, type Me } from "@/lib/api";
import { setAgentIndexAccount, useAgentIndex } from "@/lib/agent-index";
import { listedAgents } from "@/lib/agents";
import { needsYou } from "@/lib/status";
import { documentTitle, inviteToken, PageNameContext, redirectFor, routeFor, type Route } from "@/lib/nav";
import { finishSetup, homePage, setSetupAccount, startFrom, useOnboarding, useSetupClosed } from "@/lib/onboarding";
import { navigate, usePath, useSearch } from "@/lib/router";
import { isAdmin, roleOf, teamLabel, teamsOn } from "@/lib/team";
import { cn } from "@/lib/utils";
import { AccountEmailNotices } from "@/components/verify-email";
import { accountEmailPage } from "@/lib/account-email";
import { AccountPage } from "@/pages/account";
import { AccountEmailRoute } from "@/pages/account-email";
import { AgentPage } from "@/pages/agent";
import { AgentsPage } from "@/pages/agents";
import { BillingPage } from "@/pages/billing";
import { ChannelsPage } from "@/pages/channels";
import { DefinitionsPage } from "@/pages/definitions";
import { ModelsPage } from "@/pages/models";
import { OverviewPage } from "@/pages/overview";
import { RepoPage, ReposPage } from "@/pages/repos";
import { SignIn } from "@/pages/sign-in";
import { InvitePage } from "@/pages/invite";
import { GetStartedPage } from "@/pages/start";
import { TeamPage } from "@/pages/team";
import { TokensPage } from "@/pages/tokens";
import { UsagePage } from "@/pages/usage";
import { WebhooksPage } from "@/pages/webhooks";
import "@fontsource-variable/figtree";
import "@fontsource-variable/geist-mono";
import "./style.css";

const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", dark.matches);
applyTheme();
dark.addEventListener("change", applyTheme);

/** While setup is open, unfinished steps refresh this often. Get started also polls every 3s while step 3 waits. */
const SETUP_POLL_MS = 30_000;

function Spinner() {
  return (
    <div className="text-muted-foreground flex h-dvh items-center justify-center">
      <Loader2 className="animate-spin" />
    </div>
  );
}

export function App() {
  const me = useApi<Me>("/v2/me");
  const path = usePath();
  // An invite link opens signed in or not, outside the console's frame (only the invited address can join with it).
  const invite = inviteToken(path);
  if (invite) return <InvitePage token={invite} />;
  // An explicit sign-in must remain reachable even when a console session exists.
  // In particular, OAuth may need a new provider identity while preserving `next`.
  if (path === "sign-in") return <SignIn onSignedIn={() => void me.reload()} />;
  // Links from account emails and "Forgot password?" work signed in or out.
  const emailPage = accountEmailPage(path);
  if (emailPage) return <AccountEmailRoute page={emailPage} />;
  if (me.loading && !me.data) return <Spinner />;
  // A suspended account still signs in, so its owner sees why nothing else works.
  if (!me.data && me.error?.code === "tenant_suspended") return <Suspended message={me.error.message} />;
  if (!me.data) return <SignIn onSignedIn={() => void me.reload()} />;
  // The component gallery: a design reference for the team, loaded only when opened.
  if (path === "__gallery") {
    return (
      <Suspense fallback={<Spinner />}>
        <DevGallery />
      </Suspense>
    );
  }
  return <Console me={me.data} />;
}

const DevGallery = lazy(() => import("@/pages/dev-gallery").then(module => ({ default: module.DevGallery })));

function Suspended({ message }: { message: string }) {
  return (
    <main className="flex h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <RunLogo />
      <h1 className="text-lg font-medium">Account suspended</h1>
      <p role="alert" className="text-muted-foreground max-w-md text-sm">{message}</p>
      <Button
        variant="outline"
        size="sm"
        onClick={async () => {
          await api("/console/auth/logout", { method: "POST", body: {} });
          location.assign("/console/");
        }}
      >
        <LogOut /> Sign out
      </Button>
    </main>
  );
}

/**
 * Every page sits in one container (max-w-6xl, centred), so titles share one left edge everywhere. Settings and Get
 * started are narrower inside it, still on that edge.
 */
const pageWidth = (route: Route, starting: boolean) =>
  starting ? "max-w-3xl" : route.area === "settings" ? "max-w-4xl" : undefined;

function Console({ me }: { me: Me }) {
  setSetupAccount(me.tenantId);
  setAgentIndexAccount(me.tenantId);
  const path = usePath();
  const search = useSearch();
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => setNavOpen(false), [path]);
  const admin = isAdmin(me);

  // Joining a team by invite lands here with ?joined=<team>: say so once, lightly, and drop the param. The notice stays
  // until it's dismissed or you go to another page.
  const [joined, setJoined] = useState(() => new URLSearchParams(location.search).get("joined") ?? undefined);
  const joinedAt = useRef(path);
  useEffect(() => {
    if (joinedAt.current !== path) setJoined(undefined);
  }, [path]);
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (!params.has("joined")) return;
    params.delete("joined");
    const query = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, [search]);

  const redirect = redirectFor(path, search);
  useLayoutEffect(() => {
    if (redirect) navigate(redirect, { replace: true });
  }, [redirect]);

  const route = routeFor(path);
  const billing = useApi<Billing>("/v2/billing", 30_000);
  // The Agents item's count of agents that need you, from the console's one agent list. The shell reads it once a
  // minute; pages that show agents read it faster, and nothing ever polls it twice. A server from before run status
  // can't tell what needs you: no count.
  const agentIndex = useAgentIndex({ pollMs: 60_000 });
  const attention = agentIndex.agents && agentIndex.failures24h !== undefined
    ? listedAgents(agentIndex.agents).filter(needsYou).length
    : undefined;

  // Home is Get started until its steps are done or skipped. `/start` (and `?start=code`) always open it.
  const closed = useSetupClosed();
  const atHome = path === "";
  const opened = route.page === "start" || (atHome && !!startFrom(search));
  const onboarding = useOnboarding(
    opened || !closed ? SETUP_POLL_MS : undefined,
    opened || !closed,
  );
  const home = atHome ? homePage(search, { closed, ...onboarding }) : undefined;
  const starting = opened || home === "start";
  useEffect(() => {
    if (onboarding.complete) finishSetup();
  }, [onboarding.complete]);
  // Moving between pages refreshes the progress card while setup is open (the first render already fetched).
  const { reload: reloadOnboarding } = onboarding;
  const visited = useRef(path);
  useEffect(() => {
    if (visited.current === path) return;
    visited.current = path;
    if (!closed) void reloadOnboarding();
  }, [path, closed, reloadOnboarding]);

  // Until home knows which page it is, the tab just says camelRun.
  const pageKey = starting ? "start" : `${route.page}/${route.id ?? ""}`;
  const [namedPage, setNamedPage] = useState<{ key: string; name: string }>();
  const setPageName = useCallback((name?: string) => {
    setNamedPage(name ? { key: pageKey, name } : undefined);
  }, [pageKey]);
  const name = namedPage?.key === pageKey ? namedPage.name : undefined;
  const title = atHome && !home ? "camelRun" : documentTitle(path, home === "start", name);
  useEffect(() => {
    document.title = title;
  }, [title]);

  if (redirect || (atHome && !home)) return <Spinner />;

  const page = starting ? (
    <GetStartedPage billing={billing.data} onboarding={onboarding} reloadBilling={billing.reload} />
  ) : route.page === "overview" ? (
    <OverviewPage billing={billing.data} />
  ) : route.page === "agents" ? (
    <AgentsPage />
  ) : route.page === "agent" ? (
    <AgentPage id={route.id!} />
  ) : route.page === "usage" ? (
    <UsagePage />
  ) : route.page === "definitions" ? (
    <DefinitionsPage />
  ) : route.page === "repos" ? (
    <ReposPage />
  ) : route.page === "repo" ? (
    <RepoPage id={route.id!} />
  ) : route.page === "channels" ? (
    <ChannelsPage />
  ) : route.page === "webhooks" ? (
    <WebhooksPage />
  ) : route.page === "account" ? (
    <AccountPage me={me} />
  ) : route.page === "api-keys" ? (
    <TokensPage tenant={me.tenantId} role={roleOf(me)} you={me.accountId} />
  ) : route.page === "models" ? (
    <ModelsPage />
  ) : route.page === "billing" ? (
    <BillingPage billing={billing} me={me} />
  ) : route.page === "team" && teamsOn(me) ? (
    <TeamPage me={me} />
  ) : (
    <NotFound />
  );

  const sidebar: SidebarProps = {
    route,
    me,
    billing: billing.data,
    current: starting ? undefined : route.nav,
    // While home is still Get started, Overview opens the real Overview at /overview.
    overviewTo: closed ? "" : "overview",
    setup: !closed && onboarding.loaded ? onboarding.code : undefined,
    starting,
    needsYou: attention,
  };

  return (
    <div className="flex min-h-dvh flex-col lg:flex-row">
      <a
        href="#main"
        onClick={event => {
          event.preventDefault();
          document.getElementById("main")?.focus();
        }}
        className="bg-background text-foreground ring-ring ring-offset-background sr-only z-50 border px-3 py-2 text-[13px]/5 font-medium outline-none focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:ring-2 focus:ring-offset-2"
      >
        Skip to content
      </a>
      <aside className="bg-sidebar text-sidebar-foreground border-sidebar-border sticky top-0 hidden h-dvh w-60 shrink-0 border-r lg:block">
        <SidebarContent {...sidebar} />
      </aside>
      <MobileTopBar billing={billing.data} needsYou={attention} onOpenNav={() => setNavOpen(true)} />
      <NavSheet {...sidebar} open={navOpen} onOpenChange={setNavOpen} />
      <main id="main" tabIndex={-1} className="min-w-0 flex-1 outline-none">
        <div className="px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
          <div className="mx-auto max-w-6xl">
            <div className={cn("min-w-0", pageWidth(route, starting))}>
              {/* Notices sit at the top of the page's own column, the same way on every page. Billing says it in its Credit
                  panel; Get started, while step 1 is to do, says out of credit there, beside Send. */}
              {joined && <JoinedNotice team={teamLabel(me.team?.name)} onDismiss={() => setJoined(undefined)} />}
              <BalanceAlert
                billing={billing.data}
                hide={route.page === "billing" && !starting}
                hideEmpty={starting && !onboarding.code[0].done}
                canAddCredit={admin}
              />
              {/* One notice at a time: out of credit already says Add credit, and Billing explains why auto top-up is off.
                  Members can't change auto top-up, so the notice is for admins. */}
              <AutoTopUpAlert billing={billing.data} hide={!admin || route.page === "billing" || (!!billing.data && balanceNoticeShows(billing.data))} onChanged={billing.reload} />
              <V1MigrationBanner />
              {/* Account shows the email's status itself; Get started keeps the first session to its steps. */}
              <AccountEmailNotices me={me} hideVerify={starting || route.page === "account"} />
              {route.tabs === "integrations" && !starting && <IntegrationsHeader active={path} />}
              {/* Tabs inside one agent or repository keep the page mounted. */}
              <PageErrorBoundary key={pageKey}>
                {route.page !== "billing" && billing.error && !billing.data && <ErrorAlert error={billing.error} />}
                <PageNameContext value={setPageName}>{page}</PageNameContext>
              </PageErrorBoundary>
            </div>
          </div>
        </div>
      </main>
      <NavigationPrompt />
    </div>
  );
}

/** The light confirmation after joining a team by invite, at the top of the page like any notice. */
function JoinedNotice({ team, onDismiss }: { team?: string; onDismiss: () => void }) {
  return (
    <Alert role="status" className="mb-6">
      <CircleCheck />
      <AlertTitle>{team ? `You joined ${team}` : "You joined the team"}</AlertTitle>
      <AlertDescription>You can now use its agents and API keys. Anything you run is paid from the team's credit.</AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" onClick={() => { onDismiss(); navigate("settings/team"); }}>See who's on it</Button>
        <Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>
      </AlertAction>
    </Alert>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider>
      <App />
    </TooltipProvider>
  </StrictMode>,
);
