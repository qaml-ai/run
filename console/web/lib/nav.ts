import { createContext, useContext, useEffect } from "react";
import {
  Bot,
  ChartColumn,
  Cpu,
  CreditCard,
  FileCode,
  FlaskConical,
  FolderGit2,
  KeyRound,
  LayoutGrid,
  Plug,
  Settings,
  UserRound,
  Users,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
}

/** The main sidebar's first group: where you watch what your agents do. Positions never change. */
export const WATCH_NAV: NavItem[] = [
  { to: "", label: "Overview", icon: LayoutGrid },
  { to: "agents", label: "Agents", icon: Bot },
  { to: "usage", label: "Usage", icon: ChartColumn },
  { to: "experiments", label: "Experiments", icon: FlaskConical },
];

/** The second group: the building blocks you attach to agents. */
export const BUILD_NAV: NavItem[] = [
  { to: "api-keys", label: "API keys", icon: KeyRound },
  { to: "models", label: "Models", icon: Cpu },
  { to: "definitions", label: "Definitions", icon: FileCode },
  { to: "repos", label: "Repositories", icon: FolderGit2 },
  { to: "integrations/channels", label: "Integrations", icon: Plug },
];

/** Opens the Settings area, whose sidebar is SETTINGS_NAV. */
export const SETTINGS_ITEM: NavItem = { to: "settings/billing", label: "Settings", icon: Settings };

export const SETTINGS_NAV: NavItem[] = [
  { to: "settings/billing", label: "Billing", icon: CreditCard },
  { to: "settings/team", label: "Team", icon: Users },
  { to: "settings/account", label: "Account", icon: UserRound },
];

/** Places that group several pages show them as link tabs; each page keeps its own URL. */
export const TABS = {
  integrations: [
    { to: "integrations/channels", label: "Channels" },
    { to: "integrations/webhooks", label: "Webhooks" },
    { to: "integrations/credentials", label: "Credentials" },
  ],
} satisfies Record<string, { to: string; label: string }[]>;

/** An agent's page has URL tabs; no tab is Chat. The agent page reads its tab from the path. */
export const AGENT_TABS = ["runs", "evals", "files", "schedules", "settings"] as const;
/** A session's page has the same tabs, and "conversation" for a job session, whose bare URL is its by-night Runs. */
export const SESSION_TABS = ["conversation", ...AGENT_TABS] as const;
/** A repository's page has URL tabs; no tab is Files. */
export const REPO_TABS = ["files", "history"] as const;

export const HOME_TABS = {
  overview: "Overview", usage: "Usage", spend: "Spend", issues: "Issues", outcomes: "Outcomes",
} as const;
export type HomeTab = keyof typeof HOME_TABS;
type Options = { preview?: boolean };

export type Page =
  | "home" | "sql" | "agents-next" | "agent-next" | "sessions" | "session"
  | "overview" | "start" | "agents" | "agent" | "evals" | "usage" | "experiments" | "definitions" | "repos" | "repo"
  | "channels" | "webhooks" | "credentials" | "account" | "api-keys" | "models" | "billing" | "team" | "not-found";

export interface Route {
  page: Page;
  /** Which sidebar the place lives in. */
  area: "console" | "settings";
  /** The `to` of the sidebar item that is current, when one is. */
  nav?: string;
  /** Link tabs above the page (a TABS key). */
  tabs?: keyof typeof TABS;
  /** The agent's or repository's id, and its URL tab. */
  id?: string;
  tab?: string;
  homeTab?: HomeTab;
  /** The place, for the browser tab's title. */
  title: string;
}

const SETTINGS_PAGES = { account: "Account", billing: "Billing", team: "Team" } as const;
const NOT_FOUND: Route = { page: "not-found", area: "console", title: "Page not found" };

/**
 * An invite link (`/console/invite/<token>`): the page anyone who opens the link sees, signed in or not, outside the
 * console's frame. The token, or undefined for any other path.
 */
export function inviteToken(path: string): string | undefined {
  const match = /^invite\/([^/]+)$/.exec(path);
  return match ? decodeSegment(match[1]) : undefined;
}

function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    // Keep a link cut off mid-escape ("%E2%8") from throwing during routing.
    return segment;
  }
}

/** What a path (relative to /console/, no trailing slash) shows. Unknown paths are not found. */
export function routeFor(path: string, { preview = false }: Options = {}): Route {
  const [section = "", id, tab, ...extra] = path.split("/");
  if (extra.length) return NOT_FOUND;
  if (preview) {
    const homeTab = (path || "overview") as HomeTab;
    if (Object.hasOwn(HOME_TABS, homeTab)) {
      const title = homeTab === "overview" ? "Home" : `${HOME_TABS[homeTab]} · Home`;
      return { page: "home", area: "console", nav: "", homeTab, title };
    }
    if (path === "sql") return { page: "sql", area: "console", nav: "", title: "Query with SQL" };
    if (path === "agents") return { page: "agents-next", area: "console", nav: "agents", title: "Agents" };
    if (section === "agents" && id && tab === undefined) {
      return { page: "agent-next", area: "console", nav: "agents", id: decodeSegment(id), title: "Agents" };
    }
    if (path === "sessions") return { page: "sessions", area: "console", nav: "sessions", title: "Sessions" };
    if (section === "sessions" && id && (tab === undefined || (SESSION_TABS as readonly string[]).includes(tab))) {
      return { page: "session", area: "console", nav: "sessions", id: decodeSegment(id), tab, title: "Sessions" };
    }
  }
  const one = (page: Page, nav: string | undefined, title: string): Route =>
    id === undefined ? { page, area: "console", nav, title } : NOT_FOUND;
  switch (section) {
    case "":
    case "overview":
      return one("overview", "", "Overview");
    case "start":
      return one("start", undefined, "Get started");
    case "agents":
      if (id === undefined) return { page: "agents", area: "console", nav: "agents", title: "Agents" };
      if (id && (tab === undefined || (AGENT_TABS as readonly string[]).includes(tab))) {
        return { page: "agent", area: "console", nav: "agents", id, tab, title: "Agents" };
      }
      return NOT_FOUND;
    case "evals":
      return one("evals", "agents", "Suggested evals");
    case "usage":
      return one("usage", "usage", "Usage");
    case "experiments":
      return one("experiments", "experiments", "Experiments");
    case "api-keys":
      return one("api-keys", "api-keys", "API keys");
    case "models":
      return one("models", "models", "Models");
    case "definitions":
      return one("definitions", "definitions", "Definitions");
    case "repos":
      if (id === undefined) return { page: "repos", area: "console", nav: "repos", title: "Repositories" };
      if (id && (tab === undefined || (REPO_TABS as readonly string[]).includes(tab))) {
        return { page: "repo", area: "console", nav: "repos", id, tab, title: "Repositories" };
      }
      return NOT_FOUND;
    case "integrations":
      if ((id === "channels" || id === "webhooks" || id === "credentials") && tab === undefined) {
        const label = TABS.integrations.find(item => item.to === path)!.label;
        return { page: id, area: "console", nav: "integrations/channels", tabs: "integrations", title: `${label} · Integrations` };
      }
      return NOT_FOUND;
    case "settings":
      if (id && Object.hasOwn(SETTINGS_PAGES, id) && tab === undefined) {
        const page = id as keyof typeof SETTINGS_PAGES;
        return { page, area: "settings", nav: `settings/${page}`, title: `${SETTINGS_PAGES[page]} · Settings` };
      }
      return NOT_FOUND;
  }
  return NOT_FOUND;
}

/** Old and shorthand sections, and where they live now. Deeper segments are dropped. */
const MOVED: Record<string, string> = {
  tokens: "api-keys",
  billing: "settings/billing",
  account: "settings/account",
  team: "settings/team",
  telemetry: "settings/account",
  channels: "integrations/channels",
  webhooks: "integrations/webhooks",
  quickstart: "start",
  inbox: "agents",
  workspaces: "",
  computers: "",
  signup: "",
};

function movedSettingsPage(value: string | null) {
  if (value === "models") return "models";
  if (value === "api-keys" || value === "keys" || value === "tokens") return "api-keys";
}

/**
 * Where an old or shorthand URL now lives, or undefined when it is current.
 * `path` is relative to /console/, `search` includes its `?`. Legacy shorthand redirects keep the query
 * (Stripe's checkout returns to /console/billing?checkout=…).
 */
export function redirectFor(path: string, search: string, hash = "", { preview = false }: Options = {}): string | undefined {
  const [section, id, tab] = path.split("/");
  if (preview) {
    const query = new URLSearchParams(search);
    if (path === "definitions") return "agents";
    if (path === "agents") return query.has("show") || query.get("new") === "1" ? "" : undefined;
    if (path === "usage" && (query.has("days") || query.has("tab")) && !query.has("range")) return "";
    if (section === "agents" && id && routeFor(path).page === "agent") {
      // A marked definition is a preview link even when its slug looks like a runtime ID.
      if (decodeSegment(id).startsWith("agt_") && query.get("definition") !== "1") {
        return "sessions/" + path.slice("agents/".length) + search + hash;
      }
      if (tab) return "";
    }
  }
  // Needs you became Waiting: old links open the Waiting filter.
  if (path === "agents") {
    const query = new URLSearchParams(search);
    if (query.get("show") === "needs-you") {
      query.set("show", "waiting");
      return withQuery(path, query) + hash;
    }
  }
  if (section === "settings") {
    if (id) {
      const page = movedSettingsPage(id);
      return page && path === `settings/${id}` ? page + search + hash : undefined;
    }
    const query = new URLSearchParams(search);
    for (const key of ["tab", "section"]) {
      const page = movedSettingsPage(query.get(key));
      if (page) {
        query.delete(key);
        return withQuery(page, query) + hash;
      }
    }
    const page = movedSettingsPage(hash.slice(1));
    return page ? page + search : SETTINGS_ITEM.to + search + hash;
  }
  if (section === "integrations" && !id) return "integrations/channels" + search + hash;
  if (section === "volumes") return (id ? `repos/${id}` : "repos") + search + hash;
  if (Object.hasOwn(MOVED, section)) return MOVED[section] + search + hash;
  return undefined;
}

export const DRAWER_PARAMS = ["run", "issue", "person", "goal", "runs", "change", "replay"] as const;

export function ownsDrawers({ page }: Route) {
  return page === "home" || page === "agents-next" || page === "agent-next" || page === "sessions" || page === "session";
}

/** The browser tab's title: the page's place, then camelRun ("API keys · camelRun"). */
export function documentTitle(path: string, home = false, name?: string, options?: Options) {
  const route = routeFor(path, options);
  // A named page's tab leads, so its browser tabs tell apart: "Runs · support-triage · Agents · camelRun".
  const tab = name && route.page !== "session" && route.tab ? TAB_TITLES[route.tab] : undefined;
  return [tab, name, home ? "Get started" : route.title, "camelRun"].filter(Boolean).join(" · ");
}

const TAB_TITLES: Record<string, string> = { runs: "Runs", evals: "Evals", files: "Files", schedules: "Schedules", settings: "Settings", history: "History" };

export const PageNameContext = createContext<((name?: string) => void) | undefined>(undefined);

/** A detail page supplies its name once loaded, including while switching between its tabs. */
export function usePageName(name?: string) {
  const setName = useContext(PageNameContext);
  useEffect(() => {
    setName?.(name);
    return () => setName?.(undefined);
  }, [setName, name]);
}

const withQuery = (path: string, query: URLSearchParams) => (query.toString() ? `${path}?${query}` : path);
