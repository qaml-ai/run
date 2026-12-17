import { useId } from "react";
import { SidebarSearch } from "@/components/command-search";
import { ArrowLeft, ArrowUpRight, BookOpen, Bot, FlaskConical, LayoutGrid, MessageSquare } from "lucide-react";
import { Eyebrow } from "@/components/ui/eyebrow";
import { LinkTabs, PageHeader } from "@/components/page-header";
import { DOCS } from "@/lib/docs";
import { BUILD_NAV, SETTINGS_ITEM, SETTINGS_NAV, TABS, WATCH_NAV, type NavItem } from "@/lib/nav";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/**
 * A sidebar row: 32px, 13px medium. The current place has the accent ground, ink text and a 2px ink rule
 * on its left edge, so it reads in both themes without colour.
 */
export const navItem = (active: boolean) =>
  cn(
    "relative flex h-8 shrink-0 items-center gap-2.5 px-2.5 text-[13px] font-medium outline-none transition-colors",
    "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-inset",
    active
      ? "bg-accent text-foreground before:bg-foreground before:absolute before:inset-y-0 before:left-0 before:w-0.5"
      : "text-muted-foreground hover:bg-muted hover:text-foreground",
  );

function NavLink({ item, to = item.to, active, needsYou }: { item: NavItem; to?: string; active: boolean; needsYou?: number }) {
  return (
    <Link to={to} aria-current={active ? "page" : undefined} className={navItem(active)}>
      <item.icon aria-hidden="true" className="size-4 shrink-0" />
      {item.label}
      {!!needsYou && <NeedsYouCount count={needsYou} />}
    </Link>
  );
}

/**
 * How many agents' latest run failed, at the end of the Agents item: an ink square, then the number. Agents waiting
 * for a reply aren't counted. Nothing while none failed.
 */
export function NeedsYouCount({ count }: { count: number }) {
  return (
    <span className="text-foreground ml-auto flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
      <span aria-hidden="true" className="bg-foreground size-1.5" />
      {count}
      <span className="sr-only">{count === 1 ? " agent's latest run failed" : " agents' latest run failed"}</span>
    </span>
  );
}

/**
 * The main nav: what you watch (Overview, Agents, Usage), a rule, then the building blocks (API keys, Models, Definitions,
 * Repositories, Integrations). `current` is the `to` of the place shown; `overviewTo` is where Overview goes
 * ("overview" while home is still Get started, so the item always opens the real Overview). Agents carries how many
 * agents' latest run failed.
 */
export function MainNav({ current, overviewTo = "", needsYou }: { current?: string; overviewTo?: string; needsYou?: number }) {
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {WATCH_NAV.map(item => (
        <NavLink
          key={item.to}
          item={item}
          to={item.to === "" ? overviewTo : item.to}
          active={current === item.to}
          needsYou={item.to === "agents" ? needsYou : undefined}
        />
      ))}
      <div aria-hidden="true" className="bg-sidebar-border mx-2.5 my-2.5 h-px" />
      {BUILD_NAV.map(item => <NavLink key={item.to} item={item} active={current === item.to} />)}
    </nav>
  );
}

const previewItems: NavItem[] = [
  { to: "", label: "Home", icon: LayoutGrid },
  { to: "agents", label: "Agents", icon: Bot },
  { to: "sessions", label: "Sessions", icon: MessageSquare },
  { to: "experiments", label: "Experiments", icon: FlaskConical },
];

export function PreviewNav({ current, overviewTo }: { current?: string; overviewTo: string }) {
  const setup = useId();
  return (
    <>
      <SidebarSearch />
      <nav aria-label="Main" className="flex flex-col gap-0.5">
        {previewItems.map(item => (
          <NavLink key={item.to} item={item} to={item.to || overviewTo} active={current === item.to} />
        ))}
      </nav>
      <div aria-hidden="true" className="bg-sidebar-border mx-2.5 my-2.5 h-px" />
      <div id={setup} className="text-muted-foreground px-2.5 pb-1 text-xs/4 font-medium">Setup</div>
      <nav aria-labelledby={setup} className="flex flex-col gap-0.5">
        {BUILD_NAV.filter(item => item.to !== "definitions").map(item => (
          <NavLink key={item.to} item={item} active={current === item.to} />
        ))}
      </nav>
    </>
  );
}

/** Docs and Settings, at the foot of the main nav. */
export function FootNav() {
  return (
    <div className="flex flex-col gap-0.5">
      <a href={`${DOCS}/overview`} target="_blank" rel="noreferrer" className={navItem(false)}>
        <BookOpen aria-hidden="true" className="size-4 shrink-0" />
        Docs
        <span className="sr-only"> (opens in a new tab)</span>
        <ArrowUpRight aria-hidden="true" className="text-muted-foreground ml-auto size-3.5 shrink-0" />
      </a>
      <NavLink item={SETTINGS_ITEM} active={false} />
    </div>
  );
}

/** The Settings area's sidebar: the way back, the eyebrow, then its pages. */
/** With teams off (no `team` on `/v2/me`) there is no Team page. */
export function SettingsNav({ current, teams = true }: { current?: string; teams?: boolean }) {
  return (
    <div className="flex flex-col">
      <Link to="" className={navItem(false)}>
        <ArrowLeft aria-hidden="true" className="size-4 shrink-0" />
        Back to console
      </Link>
      <div className="px-2.5 pt-5 pb-2">
        <Eyebrow>Settings</Eyebrow>
      </div>
      <nav aria-label="Settings" className="flex flex-col gap-0.5">
        {SETTINGS_NAV.filter(item => teams || item.to !== "settings/team").map(item => <NavLink key={item.to} item={item} active={current === item.to} />)}
      </nav>
    </div>
  );
}

/** Underlined link tabs for a place made of several pages; each tab has its own URL. */
export function SectionTabs({ group, active, label }: { group: keyof typeof TABS; active: string; label: string }) {
  return <LinkTabs label={label} items={TABS[group].map(tab => ({ to: tab.to, label: tab.label, active: tab.to === active }))} />;
}

/**
 * The top of Integrations, shared by its tabs: one title (with its InfoTip and sentence), then the
 * link tabs. Each tab's page starts under them with its own line and action (`TabIntro`), never a second
 * title.
 */
export function IntegrationsHeader({ active }: { active: string }) {
  return (
    <>
      <PageHeader
        title="Integrations"
        info="Channels bring messages in and start runs. Webhooks send events out to your server. Credentials let agents sign in to other services."
        docs="channels"
        docsLabel="Channels docs"
        description="Connect your agents to Telegram, Slack, email, your own code and your servers."
      />
      <SectionTabs group="integrations" active={active} label="Integrations" />
    </>
  );
}
