import { Component, lazy, StrictMode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { CircleCheck, Loader2, LogOut } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { RunLogo } from "@/components/ui/logo";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MobileTopBar, NavSheet, SidebarContent, type SidebarProps } from "@/components/app-sidebar";
import { AutoTopUpAlert } from "@/components/auto-top-up";
import { BillingContext, CreditNoticeContext } from "@/lib/billing-context";
import { BalanceAlert, balanceNoticeShows } from "@/components/billing-banner";
import { V1MigrationBanner } from "@/components/v1-migration";
import { consumePreview, usePreview } from "@/lib/preview";
import { useHomeSearch } from "@/lib/home-filters";
import { PageSpinner } from "@/components/page-spinner";
import { ErrorAlert } from "@/components/common";
import { IntegrationsHeader } from "@/components/console-nav";
import { NavigationPrompt } from "@/components/navigation-prompt";
import { nudgeAccount } from "@/lib/mcp-nudge";
import { McpConnectProvider } from "@/components/mcp-connect";
import { api, useApi, type Billing, type Me } from "@/lib/api";
import { accountKey, watchAccount } from "@/lib/account-session";
import { stopOnboardingEvents } from "@/lib/onboarding-events";
import { retryUpdates, useUpdateStatus } from "@/lib/updating";
import { resetAgentIndex, setAgentIndexAccount, useAgentIndex } from "@/lib/agent-index";
import { listedAgents } from "@/lib/agents";
import { latestRunFailed } from "@/lib/status";
import { documentTitle, inviteToken, ownsDrawers, PageNameContext, redirectFor, routeFor, type Route } from "@/lib/nav";
import { finishSetup, homePage, setSetupAccount, startFrom, useOnboarding, useSetupClosed } from "@/lib/onboarding";
import { navigate, usePath, useSearch } from "@/lib/router";
import { isAdmin, roleOf, teamLabel, teamsOn } from "@/lib/team";
import { cn, lazyNamed, reloadOnChunkError, syncSystemTheme } from "@/lib/utils";
import { AccountEmailNotices } from "@/components/verify-email";
import { discardUnscopedSentRuns, SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";
import { accountEmailPage } from "@/lib/account-email";
import "@fontsource-variable/figtree";
import "@fontsource-variable/geist-mono";
import "./style.css";

reloadOnChunkError();
syncSystemTheme();

const StatusPanel = lazy(() =>
  import("@/components/brand").then(
    module => ({ default: module.StatusPanel }),
    () => ({
      default: ({ label, detail, action }: { code: string; label: string; detail: ReactNode; action?: ReactNode }) => (
        <main className="flex min-h-[40dvh] flex-col items-center justify-center gap-3 p-6 text-center">
          <h1 className="text-[15px]/[22px] font-semibold">{label}</h1>
          <p className="text-muted-foreground max-w-sm text-[13px]/5">{detail}</p>
          {action && <div className="mt-1">{action}</div>}
        </main>
      ),
    }),
  ),
);
const HomePage = lazyNamed(() => import("@/pages/home/home"), "HomePage");
const AgentsListPage = lazyNamed(() => import("@/pages/agents-next/list"), "AgentsListPage");
const AgentDetailPage = lazyNamed(() => import("@/pages/agents-next/agent"), "AgentDetailPage");
const SessionsListPage = lazyNamed(() => import("@/pages/sessions/list"), "SessionsListPage");
const SessionPage = lazyNamed(() => import("@/pages/sessions/session"), "SessionPage");
const DrawerHost = lazyNamed(() => import("@/components/obs/drawer-host"), "DrawerHost");
const McpNudge = lazyNamed(() => import("@/components/mcp-nudge"), "McpNudge");
const NotFound = lazyNamed(() => import("@/components/not-found"), "NotFound");
const AccountPage = lazyNamed(() => import("@/pages/account"), "AccountPage");
const AccountEmailRoute = lazyNamed(() => import("@/pages/account-email"), "AccountEmailRoute");
const AgentPage = lazyNamed(() => import("@/pages/agent"), "AgentPage");
const AgentsPage = lazyNamed(() => import("@/pages/agents"), "AgentsPage");
const BillingPage = lazyNamed(() => import("@/pages/billing"), "BillingPage");
const ChannelsPage = lazyNamed(() => import("@/pages/channels"), "ChannelsPage");
const DefinitionsPage = lazyNamed(() => import("@/pages/definitions"), "DefinitionsPage");
const EvalsPage = lazyNamed(() => import("@/pages/evals"), "EvalsPage");
const ExperimentsPage = lazyNamed(() => import("@/pages/experiments"), "ExperimentsPage");
const DevGallery = lazyNamed(() => import("@/pages/dev-gallery"), "DevGallery");
const InvitePage = lazyNamed(() => import("@/pages/invite"), "InvitePage");
const ModelsPage = lazyNamed(() => import("@/pages/models"), "ModelsPage");
const OverviewPage = lazyNamed(() => import("@/pages/overview"), "OverviewPage");
const RepoPage = lazyNamed(() => import("@/pages/repos"), "RepoPage");
const ReposPage = lazyNamed(() => import("@/pages/repos"), "ReposPage");
const SignIn = lazyNamed(() => import("@/pages/sign-in"), "SignIn");
const GetStartedPage = lazyNamed(() => import("@/pages/start"), "GetStartedPage");
const TeamPage = lazyNamed(() => import("@/pages/team"), "TeamPage");
const TokensPage = lazyNamed(() => import("@/pages/tokens"), "TokensPage");
const UsagePage = lazyNamed(() => import("@/pages/usage"), "UsagePage");
const WebhooksPage = lazyNamed(() => import("@/pages/webhooks"), "WebhooksPage");
const CredentialsPage = lazyNamed(() => import("@/pages/credential-store"), "CredentialsPage");

/** While setup is open, unfinished steps refresh this often. Get started also polls every 3s while step 3 waits. */
const SETUP_POLL_MS = 30_000;

function Spinner() {
  return (
    <div className="text-muted-foreground flex h-dvh items-center justify-center">
      <Loader2 className="animate-spin" />
    </div>
  );
}

/** A page that fails to render shows an error in place of itself; the rest of the console stays usable. */
class PageErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Suspense fallback={<PageSpinner />}>
        <StatusPanel code="ERROR" label="Something went wrong" detail="The request could not be completed."
          action={<Button onClick={() => location.reload()}>Reload</Button>} />
      </Suspense>
    );
  }
}

// The page and account menu stay usable if the optional card fails to load.
class McpNudgeBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}

function LazyScreen({ children }: { children: ReactNode }) {
  return (
    <PageErrorBoundary>
      <Suspense fallback={<Spinner />}>{children}</Suspense>
    </PageErrorBoundary>
  );
}

function UpdateNotice() {
  const status = useUpdateStatus();
  const [target, setTarget] = useState<HTMLElement>(document.body);
  // A modal can stay open while its save waits. Keep Retry inside the active keyboard focus scope.
  useLayoutEffect(() => {
    if (!status) return;
    const place = () => {
      const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][data-open], [role="alertdialog"][data-open]');
      setTarget(dialogs[dialogs.length - 1] ?? document.body);
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["data-open"] });
    return () => observer.disconnect();
  }, [status]);
  if (!status) return null;
  return createPortal(
    <div role="status" aria-live="polite" className="pointer-events-auto bg-card text-card-foreground fixed top-4 left-1/2 z-[100] flex w-max max-w-[95vw] -translate-x-1/2 items-center gap-3 border px-4 py-3 text-sm shadow-md">
      {status === "manual" ? (
        <>Still updating. Try again when you’re ready.<Button type="button" size="sm" variant="outline" onClick={retryUpdates}>Retry</Button></>
      ) : (
        <><Loader2 className="text-muted-foreground size-4 animate-spin" />Updating, back in a minute</>
      )}
    </div>,
    target,
  );
}

export function App() {
  return <><UpdateNotice /><Session /></>;
}

function Session() {
  const me = useApi<Me>("/v2/me");
  const path = usePath();
  // An invite link opens signed in or not, outside the console's frame (only the invited address can join with it).
  const invite = inviteToken(path);
  if (invite) return <LazyScreen key={path}><InvitePage token={invite} /></LazyScreen>;
  // An explicit sign-in must remain reachable even when a console session exists.
  // In particular, OAuth may need a new provider identity while preserving `next`.
  if (path === "sign-in") return <LazyScreen key="sign-in"><SignIn onSignedIn={() => me.data ? location.reload() : void me.reload()} /></LazyScreen>;
  // Links from account emails and "Forgot password?" work signed in or out.
  const emailPage = accountEmailPage(path);
  if (emailPage) return <LazyScreen key={path}><AccountEmailRoute page={emailPage} /></LazyScreen>;
  if (me.loading && !me.data) return <Spinner />;
  // A suspended account still signs in, so its owner sees why nothing else works.
  if (!me.data && me.error?.code === "tenant_suspended") return <Suspended message={me.error.message} />;
  if (!me.data) return <LazyScreen key="sign-in"><SignIn onSignedIn={() => void me.reload()} /></LazyScreen>;
  return (
    <SentRunScope value={sentRunScope(me.data)}>
      <SignedIn key={accountKey(me.data)} me={me.data} path={path} />
    </SentRunScope>
  );
}

function SignedIn({ me, path }: { me: Me; path: string }) {
  const initialized = useRef(false);
  const [ready, setReady] = useState(false);
  const [stale, setStale] = useState(false);
  useEffect(discardUnscopedSentRuns, []);
  useLayoutEffect(() => watchAccount(me, () => api<Me>("/v2/me", { manualRetry: true }), () => {
    stopOnboardingEvents({ discard: true });
    resetAgentIndex();
    setStale(true);
  }), [me]);
  useLayoutEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    consumePreview(me, () => setReady(true));
  }, [me]);
  if (stale || !ready) return <Spinner />;
  // The component gallery: a design reference for the team, loaded only when opened.
  if (path === "__gallery") {
    return (
      <LazyScreen key={path}>
        <DevGallery />
      </LazyScreen>
    );
  }
  return <Console me={me} />;
}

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

/**
 * The shell's columns: the desktop sidebar's width, the page's gutters and its centred column. The coding-tool card's
 * frame repeats them, so the card ends on the page's right edge at every width, in the preview too.
 */
const shellColumns = (preview: boolean) => ({
  sidebar: cn("w-60 shrink-0", preview && "lg:max-[1370px]:w-[220px]"),
  gutters: cn("px-4 sm:px-6 lg:px-10", preview && "lg:max-[1370px]:px-8"),
  column: "mx-auto max-w-6xl",
});

function Console({ me }: { me: Me }) {
  const preview = usePreview();
  const shell = shellColumns(preview);
  setSetupAccount(me.tenantId);
  setAgentIndexAccount(accountKey(me));
  const path = usePath();
  const search = useSearch();
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => setNavOpen(false), [path]);
  // The coding-tool card's room at the foot of the page, while it floats over the page's bottom-right corner.
  const [nudgeRoom, setNudgeRoom] = useState(0);
  useLayoutEffect(() => {
    if (!nudgeRoom) return;
    const scroller = document.scrollingElement instanceof HTMLElement ? document.scrollingElement : document.documentElement;
    const previous = scroller.style.scrollPaddingBottom;
    scroller.style.scrollPaddingBottom = `${nudgeRoom}px`;

    // Scroll padding protects the next Tab. Once the page has room, uncover any control already focused.
    const active = document.activeElement;
    const card = document.querySelector('[data-slot="mcp-nudge"]');
    if (active && card && !active.contains(card) && !card.contains(active)) {
      const box = active.getBoundingClientRect();
      const cover = card.getBoundingClientRect();
      if (box.right > cover.left && box.left < cover.right && box.bottom > cover.top && box.top < cover.bottom) {
        active.scrollIntoView({ block: "nearest" });
      }
    }
    return () => { scroller.style.scrollPaddingBottom = previous; };
  }, [nudgeRoom]);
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

  const target = redirectFor(path, search, location.hash, { preview });
  // An empty target means Home in preview. Main ignores empty shorthand redirects.
  const redirect = preview ? target : target || undefined;
  useLayoutEffect(() => {
    if (redirect !== undefined) navigate(redirect, { replace: true });
  }, [redirect]);

  const route = routeFor(path, { preview });
  const [localCreditNotices, setLocalCreditNotices] = useState(0);
  const billing = useApi<Billing>("/v2/billing", 30_000);
  // The Agents item's count of agents whose latest run failed, from the console's one agent list. Agents waiting for a
  // reply don't count: that reply is mostly someone else's to give. The shell reads it once a minute; pages that show
  // agents read it faster, and nothing ever polls it twice. A server from before run status can't tell: no count.
  const agentIndex = useAgentIndex({ pollMs: 60_000 });
  const attention = agentIndex.agents && agentIndex.failures24h !== undefined
    ? listedAgents(agentIndex.agents).filter(latestRunFailed).length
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
  const showingHome = route.page === "home" && redirect === undefined && (!atHome || home === "overview");
  const account = nudgeAccount(me);
  const homeSearch = useHomeSearch(`${account}:${me.tenantId}`, preview, showingHome ? search : undefined);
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
  const title = atHome && !home ? "camelRun" : documentTitle(path, home === "start", name, { preview });
  useEffect(() => {
    document.title = title;
  }, [title]);

  if (redirect !== undefined || (atHome && !home)) return <Spinner />;

  const page = starting ? (
    <GetStartedPage billing={billing.data} onboarding={onboarding} reloadBilling={billing.reload} />
  ) : route.page === "home" ? (
    <HomePage team={me.name} />
  ) : route.page === "agents-next" ? (
    <AgentsListPage />
  ) : route.page === "agent-next" ? (
    <AgentDetailPage slug={route.id!} />
  ) : route.page === "sessions" ? (
    <SessionsListPage />
  ) : route.page === "session" ? (
    <SessionPage id={route.id!} tab={route.tab} />
  ) : route.page === "overview" ? (
    <OverviewPage billing={billing.data} />
  ) : route.page === "agents" ? (
    <AgentsPage />
  ) : route.page === "agent" ? (
    <AgentPage id={route.id!} />
  ) : route.page === "evals" ? (
    <EvalsPage />
  ) : route.page === "experiments" ? (
    <ExperimentsPage />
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
  ) : route.page === "credentials" ? (
    isAdmin(me) ? <CredentialsPage /> : <p>Only team admins can manage credentials and vaults.</p>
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
    overviewTo: (closed ? "" : "overview") + homeSearch,
    setup: !closed && onboarding.loaded ? onboarding.code : undefined,
    starting,
    preview,
    needsYou: preview ? undefined : attention,
  };

  return (
    // The steps to connect a coding tool, which the corner card and the account menu both open.
    <McpConnectProvider key={`${me.tenantId}:${account}`} account={account}>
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
        <aside className={cn("bg-sidebar text-sidebar-foreground border-sidebar-border sticky top-0 hidden h-dvh border-r lg:block", shell.sidebar)}>
          <SidebarContent {...sidebar} />
        </aside>
        <MobileTopBar billing={billing.data} needsYou={sidebar.needsYou} homeTo={preview ? sidebar.overviewTo : ""} onOpenNav={() => setNavOpen(true)} />
        <NavSheet {...sidebar} open={navOpen} onOpenChange={setNavOpen} />
        <main id="main" tabIndex={-1} className="min-w-0 flex-1 outline-none">
          {/* While the card shows, `--nudge-room` is its room, for a bar stuck to the window's foot to rise above it. */}
          <div className={cn("py-6 lg:py-8", shell.gutters)}
            style={nudgeRoom ? { paddingBottom: nudgeRoom, "--nudge-room": `${nudgeRoom}px` } as React.CSSProperties : undefined}>
            <div className={shell.column}>
              <div className={cn("min-w-0", pageWidth(route, starting))}>
                {/* Notices sit at the top of the page's own column, the same way on every page. Billing says it in its Credit
                    panel; Get started, while step 1 is to do, says out of credit there, beside Send. */}
                {joined && <JoinedNotice team={teamLabel(me.team?.name)} onDismiss={() => setJoined(undefined)} />}
                <BalanceAlert
                  billing={billing.data}
                  hide={localCreditNotices > 0 || (route.page === "billing" && !starting)}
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
                  <PageNameContext value={setPageName}>
                    <BillingContext value={{ billing: billing.data, canAddCredit: admin, reloadBilling: () => void billing.reload() }}>
                      <CreditNoticeContext value={setLocalCreditNotices}>
                        <Suspense fallback={<PageSpinner />}>{page}</Suspense>
                      </CreditNoticeContext>
                    </BillingContext>
                  </PageNameContext>
                </PageErrorBoundary>
              </div>
            </div>
          </div>
        </main>
        {/* Once Get started is closed: use camelRun from a coding tool. Over the page's bottom-right corner, on desktop
            only; the page keeps room at its foot so nothing stays under it. Its frame lays out like the page, so the card
            ends where the page's column does, and lets clicks through to the page everywhere but the card. The
            preview's Home sits it out: that page already offers the same beside its tabs. */}
        <div data-slot="mcp-nudge-frame" className="pointer-events-none fixed inset-x-0 bottom-6 z-40 hidden lg:flex">
          <div className={shell.sidebar} />
          <div className={cn("min-w-0 flex-1", shell.gutters)}>
            <div className={cn(shell.column, "flex justify-end")}>
              <McpNudgeBoundary>
                <Suspense fallback={null}>
                  <McpNudge account={account} eligible={!starting && closed && route.page !== "home"} onRoom={setNudgeRoom} />
                </Suspense>
              </McpNudgeBoundary>
            </div>
          </div>
        </div>
        {!starting && ownsDrawers(route) && <PageErrorBoundary><Suspense fallback={null}><DrawerHost /></Suspense></PageErrorBoundary>}
        <NavigationPrompt />
      </div>
    </McpConnectProvider>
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
