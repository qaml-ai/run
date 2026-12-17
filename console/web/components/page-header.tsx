import type { ReactNode } from "react";
import { InfoTip } from "@/components/info-tip";
import type { DocsPage } from "@/lib/docs";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/**
 * The top of every page: an optional breadcrumb, the title with its InfoTip, one plain sentence, and at most one
 * primary and one secondary action (more go in a `…` RowMenu). Hide the primary while the page's list is empty; the
 * empty state carries the one call to action. On phones the actions wrap under the sentence.
 *
 *   <PageHeader
 *     title="Agents"
 *     info="An agent is a conversation that keeps its history, files and settings. It sleeps when idle and wakes when you send it a run."
 *     docs="concepts" docsLabel="Agents docs"
 *     description="Every agent your account has, newest activity first."
 *     actions={<Button>New agent</Button>}
 *   />
 *
 * `docs` alone (the old API) still works: the InfoTip then holds just the docs link.
 */
export function PageHeader({ title, description, actions, docs, docsLabel, info, infoLabel, breadcrumb, status, className }: {
  title: ReactNode;
  /** One sentence, no links. */
  description?: ReactNode;
  /** Secondary first, primary last. */
  actions?: ReactNode;
  docs?: DocsPage;
  docsLabel?: string;
  /** The InfoTip's two sentences. */
  info?: ReactNode;
  /** The InfoTip's name for screen readers; defaults to "About <title>". */
  infoLabel?: string;
  /** A `Breadcrumb` above the title, on detail pages. */
  breadcrumb?: ReactNode;
  /** Beside the title: a StatusBadge, or muted text such as "Idle". */
  status?: ReactNode;
  className?: string;
}) {
  const tipLabel = infoLabel ?? (typeof title === "string" ? `About ${title.toLowerCase()}` : "About this page");
  return (
    <header data-slot="page-header" className={cn("flex flex-col gap-4 pb-6 sm:flex-row sm:items-start sm:justify-between", className)}>
      <div className="min-w-0 flex-1">
        {breadcrumb && <div className="mb-2">{breadcrumb}</div>}
        <TitleLine title={title} tip={(info || docs) && <InfoTip label={tipLabel} docs={docs} docsLabel={docsLabel}>{info}</InfoTip>} status={status} />
        {description && <p className="text-muted-foreground mt-1 max-w-2xl text-sm/5 text-pretty">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">{actions}</div>}
    </header>
  );
}

/**
 * A page title with its InfoTip and status after it. The title is inline, so a long one wraps and the tip and status
 * follow its last word instead of dropping onto a line of their own. 24px, 20px on phones.
 */
function TitleLine({ title, tip, status }: { title: ReactNode; tip?: ReactNode; status?: ReactNode }) {
  return (
    <div className="min-w-0 flex-1 text-2xl/8 max-sm:text-xl/8">
      <h1 className="inline font-semibold break-words">{title}</h1>
      {tip && <span className="ml-2 inline-flex h-8 items-center align-top">{tip}</span>}
      {status && <span className="ml-3 inline-flex h-8 items-center align-top">{status}</span>}
    </div>
  );
}

/**
 * The top of a detail page (one agent, one repository), the same on both: the breadcrumb on its own row; then the
 * title with its InfoTip and status on the left and the actions on the right, centred on the title; then one muted
 * meta line (identifiers in Geist Mono, relations as links); then the page's `LinkTabs`, 24px below.
 *
 *   <DetailHeader
 *     breadcrumb={<Breadcrumb>…</Breadcrumb>}
 *     title="support-triage"
 *     info="Your code reaches this agent by its name." docs="concepts" docsLabel="Agents docs"
 *     status={<Status status={agentStatus(agent)} />}
 *     actions={<RowMenu size="icon" items={…} />}
 *     meta={[<Link …>claude-sonnet-4-5</Link>, <RefLink to="definitions?edit=support-agent">support-agent</RefLink>]}
 *     tabs={<LinkTabs label="Agent" items={…} />}
 *   />
 */
export function DetailHeader({ breadcrumb, title, info, infoLabel, docs, docsLabel, status, actions, meta, tabs }: {
  breadcrumb: ReactNode;
  title: ReactNode;
  /** The InfoTip's two sentences. */
  info?: ReactNode;
  infoLabel?: string;
  docs?: DocsPage;
  docsLabel?: string;
  /** Beside the title: a `Status` (badge, or muted text such as "Idle"). */
  status?: ReactNode;
  /** Right of the title: at most one button and the `…` menu, default size. */
  actions?: ReactNode;
  /** The meta line's parts, joined with " · ". Falsy parts are skipped. */
  meta?: ReactNode[];
  tabs?: ReactNode;
}) {
  const parts = (meta ?? []).filter(Boolean);
  const tipLabel = infoLabel ?? (typeof title === "string" ? `About ${title}` : "About this page");
  return (
    <>
      <header data-slot="detail-header" className="pb-6">
        <div className="mb-2 flex h-5 min-w-0 items-center">{breadcrumb}</div>
        <div className="flex min-h-8 items-start gap-3">
          <TitleLine title={title} tip={(info || docs) && <InfoTip label={tipLabel} docs={docs} docsLabel={docsLabel}>{info}</InfoTip>} status={status} />
          {actions && <div className="flex h-8 shrink-0 items-center gap-2">{actions}</div>}
        </div>
        {parts.length > 0 && (
          <div data-slot="detail-meta" className="text-muted-foreground mt-1 flex min-h-5 min-w-0 flex-wrap items-center gap-x-1.5 text-[13px]/5">
            {/* Each separator travels with the part after it, so a wrapped line never ends on a "·". */}
            {parts.map((part, at) => (
              <span key={at} className="flex min-w-0 items-center gap-x-1.5">
                {at > 0 && <span aria-hidden="true">·</span>}
                {part}
              </span>
            ))}
          </div>
        )}
      </header>
      {tabs}
    </>
  );
}

export interface LinkTab {
  /** The gallery uses one destination for several sample tabs. */
  key?: string;
  to: string;
  label: ReactNode;
  active: boolean;
  /** After the label, e.g. the unsaved-changes square on an agent's Settings tab. */
  marker?: ReactNode;
}

/**
 * Underlined link tabs; each tab has its own URL, so a tab can be shared. Under a `DetailHeader` (Agent, Repository)
 * and under Integrations' header. On phones the row scrolls sideways, to the screen's edge.
 */
export function LinkTabs({ label, items, className, end }: { label: string; items: LinkTab[]; className?: string; end?: ReactNode }) {
  return (
    <nav aria-label={label} className={cn("no-scrollbar -mx-4 mb-6 flex gap-6 overflow-x-auto border-b px-4 sm:mx-0 sm:px-0", className)}>
      {items.map(item => (
        <Link
          key={item.key ?? item.to}
          to={item.to}
          aria-current={item.active ? "page" : undefined}
          className={cn(
            "focus-visible:ring-ring -mb-px flex shrink-0 items-center border-b-2 pt-1 pb-2.5 text-sm/5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset",
            item.active ? "border-foreground text-foreground" : "text-muted-foreground hover:text-foreground border-transparent",
          )}
        >
          {item.label}
          {item.marker}
        </Link>
      ))}
      {end && <div className="ml-auto flex items-center pt-1 pb-2.5">{end}</div>}
    </nav>
  );
}

/**
 * The first line of a tab under a page's tabs (Integrations' Channels and Webhooks, an agent's Schedules, a
 * repository's Files): one plain sentence on the left and the tab's add action on the right, a default-size primary
 * `Button` whose verb matches its empty state. Hide the action while the tab's list is empty (the empty state carries
 * it); the line keeps its height either way, so nothing under it moves.
 */
export function TabIntro({ children, action, className }: { children: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div data-slot="tab-intro" className={cn("flex flex-col gap-3 pb-4 sm:min-h-12 sm:flex-row sm:items-start sm:justify-between", className)}>
      <p className="text-muted-foreground min-w-0 text-sm/5 text-pretty sm:pt-1.5">{children}</p>
      {action && <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">{action}</div>}
    </div>
  );
}
