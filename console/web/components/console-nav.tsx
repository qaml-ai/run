import type { ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, BookOpen } from "lucide-react";
import { LinkTabs, PageHeader } from "@/components/page-header";
import { DOCS } from "@/lib/docs";
import { SETTINGS_ITEM, SETTINGS_NAV, TABS, type NavItem } from "@/lib/nav";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/**
 * A sidebar row: 32px, 13px medium. The current place has the accent ground, ink text and a 2px ink rule
 * on its left edge, so it reads in both themes without colour.
 */
const navItem = (active: boolean) =>
  cn(
    "relative flex h-8 shrink-0 items-center gap-2.5 px-2.5 text-[13px] font-medium outline-none transition-colors",
    "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-inset",
    active
      ? "bg-accent text-foreground before:bg-foreground before:absolute before:inset-y-0 before:left-0 before:w-0.5"
      : "text-muted-foreground hover:bg-muted hover:text-foreground",
  );

export function NavLink({ item, to = item.to, active }: { item: NavItem; to?: string; active: boolean; }) {
  return (
    <Link to={to} aria-current={active ? "page" : undefined} className={navItem(active)}>
      <item.icon aria-hidden="true" className="size-4 shrink-0" />
      {item.label}
    </Link>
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

/** Settings shares search with the main sidebar. Hide Team when /v2/me has no team. */
export function SettingsNav({ current, teams = true, search }: {
  current?: string; teams?: boolean; search?: ReactNode;
}) {
  return (
    <div className="flex flex-col">
      {search}
      <Link to="" className={navItem(false)}>
        <ArrowLeft aria-hidden="true" className="size-4 shrink-0" />
        Back to console
      </Link>
      <div className="text-muted-foreground px-2.5 pt-5 pb-1 text-xs/4 font-medium">Settings</div>
      <nav aria-label="Settings" className="flex flex-col gap-0.5">
        {SETTINGS_NAV.filter(item => teams || item.to !== "settings/team").map(item => <NavLink key={item.to} item={item} active={current === item.to} />)}
      </nav>
    </div>
  );
}

/** Underlined link tabs for a place made of several pages; each tab has its own URL. */
function SectionTabs({ group, active, label }: { group: keyof typeof TABS; active: string; label: string }) {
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
