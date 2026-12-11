import { createContext, useContext, useEffect } from "react";
import {
  Bot,
  ChartColumn,
  Cpu,
  CreditCard,
  FileCode,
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
];

/** The second group: the building blocks you attach to agents. */
export const BUILD_NAV: NavItem[] = [
  { to: "definitions", label: "Definitions", icon: FileCode },
  { to: "repos", label: "Repositories", icon: FolderGit2 },
  { to: "integrations/channels", label: "Integrations", icon: Plug },
];

/** Opens the Settings area, whose sidebar is SETTINGS_NAV. */
export const SETTINGS_ITEM: NavItem = { to: "settings/api-keys", label: "Settings", icon: Settings };

export const SETTINGS_NAV: NavItem[] = [
  { to: "settings/api-keys", label: "API keys", icon: KeyRound },
  { to: "settings/models", label: "Models", icon: Cpu },
  { to: "settings/billing", label: "Billing", icon: CreditCard },
  { to: "settings/team", label: "Team", icon: Users },
  { to: "settings/account", label: "Account", icon: UserRound },
];

/** Places that group several pages show them as link tabs; each page keeps its own URL. */
export const TABS = {
  integrations: [
    { to: "integrations/channels", label: "Channels" },
    { to: "integrations/webhooks", label: "Webhooks" },
  ],
} satisfies Record<string, { to: string; label: string }[]>;

/** An agent's page has URL tabs; no tab is Chat. The agent page reads its tab from the path. */
export const AGENT_TABS = ["runs", "files", "schedules", "settings"] as const;
/** A repository's page has URL tabs; no tab is Files. */
export const REPO_TABS = ["files", "history"] as const;

export type Page =
  | "overview" | "start" | "agents" | "agent" | "usage" | "definitions" | "repos" | "repo"
  | "channels" | "webhooks" | "account" | "api-keys" | "models" | "billing" | "team" | "not-found";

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
  /** The place, for the browser tab's title. */
  title: string;
}

const SETTINGS_PAGES = { account: "Account", "api-keys": "API keys", models: "Models", billing: "Billing", team: "Team" } as const;
const NOT_FOUND: Route = { page: "not-found", area: "console", title: "Page not found" };

/**
 * An invite link (`/console/invite/<token>`): the page anyone who opens the link sees, signed in or not, outside the
 * console's frame. The token, or undefined for any other path.
 */
export function inviteToken(path: string): string | undefined {
  const match = /^invite\/([^/]+)$/.exec(path);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    // A link cut off mid-escape ("%E2%8") still opens the invite page, which says the link doesn't work.
    return match[1];
  }
}

/** What a path (relative to /console/, no trailing slash) shows. Unknown paths are not found. */
export function routeFor(path: string): Route {
  const [section = "", id, tab, ...extra] = path.split("/");
  if (extra.length) return NOT_FOUND;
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
    case "usage":
      return one("usage", "usage", "Usage");
    case "definitions":
      return one("definitions", "definitions", "Definitions");
    case "repos":
      if (id === undefined) return { page: "repos", area: "console", nav: "repos", title: "Repositories" };
      if (id && (tab === undefined || (REPO_TABS as readonly string[]).includes(tab))) {
        return { page: "repo", area: "console", nav: "repos", id, tab, title: "Repositories" };
      }
      return NOT_FOUND;
    case "integrations":
      if ((id === "channels" || id === "webhooks") && tab === undefined) {
        const label = id === "channels" ? "Channels" : "Webhooks";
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
  tokens: "settings/api-keys",
  models: "settings/models",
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

/**
 * Where an old or shorthand URL now lives, or undefined when it is current.
 * `path` is relative to /console/, `search` includes its `?`. The query always travels along
 * (Stripe's checkout returns to /console/billing?checkout=…).
 */
export function redirectFor(path: string, search: string): string | undefined {
  const [section, id] = path.split("/");
  const query = new URLSearchParams(search);
  if (path === "agents" && query.get("show") === "needs-you") {
    query.set("show", "waiting");
    return withQuery(path, query);
  }
  if (section === "settings" && !id) return withQuery(SETTINGS_ITEM.to, query);
  if (section === "integrations" && !id) return withQuery("integrations/channels", query);
  if (section === "volumes") return withQuery(id ? `repos/${id}` : "repos", query);
  if (Object.hasOwn(MOVED, section)) return withQuery(MOVED[section], query);
  return undefined;
}

/** The browser tab's title: the page's place, then camelRun ("API keys · Settings · camelRun"). */
export function documentTitle(path: string, home = false, name?: string) {
  const route = routeFor(path);
  // A named page's tab leads, so its browser tabs tell apart: "Runs · support-triage · Agents · camelRun".
  const tab = name && route.tab ? TAB_TITLES[route.tab] : undefined;
  return [tab, name, home ? "Get started" : route.title, "camelRun"].filter(Boolean).join(" · ");
}

const TAB_TITLES: Record<string, string> = { runs: "Runs", files: "Files", schedules: "Schedules", settings: "Settings", history: "History" };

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
