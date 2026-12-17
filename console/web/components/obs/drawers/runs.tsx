import { warehouseTimestamp } from "@/lib/client/warehouse-time";
import { useLayoutEffect, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { FilterRadioItem } from "@/components/obs/filter-radio-item";
import { InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAgents } from "@/lib/client/agents";
import { isAnalyticsUnavailable } from "@/lib/client/analytics";
import { listIssues } from "@/lib/client/issues";
import { useMe } from "@/lib/client/me";
import { useRead } from "@/lib/client/request";
import { summarizeRuns, useRecordedRuns, useRunList } from "@/lib/client/runs";
import type { Bounds, RunStatus } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { formatCount, formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { categoryWords } from "./run-list";
import { RunTable } from "./run-table";
import { indexQuery, isRecorded, parseRunsFilter, recordedQuery, runsDrawerValue, type RunsFilter } from "./runs-filter";
import {
  DrawerMessage, DrawerSkeleton, localDay, MetaSkeleton, promptDates, promptLead, RetryButton, useDrawerWindow, useReturnToPlace, whenPhrase,
} from "./shared";

/** The status menu's choices. "In progress" covers every run that hasn't ended. */
const STATUSES = {
  failed: { label: "Failed", statuses: ["failed"] },
  completed: { label: "Completed", statuses: ["completed"] },
  cancelled: { label: "Stopped", statuses: ["cancelled"] },
  active: { label: "In progress", statuses: ["queued", "running", "input_required"] },
} as const satisfies Record<string, { label: string; statuses: readonly RunStatus[] }>;
type StatusKey = keyof typeof STATUSES;
type Counts = Partial<Record<StatusKey, number>> & { total: number };
type Ui = { status?: StatusKey; agent?: string; shown: number };
const PAGE = 25;
const short = (model: string) => model.replace(/^[^/]+\//, "");

export function RunsDrawer({ value }: { value: string }) {
  const base = useMemo(() => parseRunsFilter(value), [value]);
  const homeWindow = useDrawerWindow();
  const window: Bounds = base.since !== undefined && base.until !== undefined ? { since: base.since, until: base.until } : homeWindow;
  const scoped = { ...base, ...window };
  const recorded = isRecorded(base);
  const scopedAgent = base.agent ?? (base.session ? "" : undefined);

  // The filters live in this history entry, so Back from a run returns to the same list.
  const [ui, setUi] = useState<Ui>(() => ({ shown: PAGE, ...history.state?.runsUi }));
  useLayoutEffect(() => { history.replaceState({ ...history.state, runsUi: ui }, ""); }, [ui]);
  const status = ui.status ? STATUSES[ui.status].statuses : base.status;
  const agent = ui.agent ?? base.agent;
  const list = useRunList(recorded
    ? { kind: "recorded", query: { ...recordedQuery(scoped), agent, status: status as ("completed" | "failed" | "cancelled")[] | undefined } }
    : { kind: "index", query: { ...indexQuery(scoped), agent, status: status ? [...status] : undefined } }, ui.shown);

  // Whole-list counts for the header, and cross-filtered counts for the menus.
  const all = useCounts(scoped, recorded, {});
  const agentOnly = useCounts(scoped, recorded, { agent }, ui.agent !== undefined);
  const byStatus = ui.agent !== undefined ? agentOnly : all;
  const team = useMe().data?.name;

  const total = list.total;
  const allTotal = all.data?.total;
  const title = runsTitle(base, allTotal, window, all.truncated);
  const issue = useIssueName(base.issue, window);
  const filtered = !!ui.status || ui.agent !== undefined;
  const statusLabel = ui.status ? STATUSES[ui.status].label.toLowerCase() : undefined;
  const prompt = `${promptLead(team)} ${title.replace(/^Runs/, "runs")} (${promptDates(window)}${filterWords(base)})`
    + `${filtered ? `, only ${[statusLabel, ui.agent && `on ${ui.agent}`].filter(Boolean).join(" ")}` : ""}. `
    + "Group them by cause, say what they have in common, and pick the one run I should read first.";

  const unavailable = recorded && list.error && isAnalyticsUnavailable(list.error);
  useReturnToPlace(list.runs.length > 0);
  const failedToLoad = list.error && !unavailable;
  let body;
  if (unavailable) {
    body = (
      <DrawerMessage title="This list isn't available right now" action={(
        <span className="flex items-center gap-4">
          <RetryButton onClick={() => void list.reload()} />
          <InlineLink onClick={() => openDrawer("runs", runsDrawerValue({ status: ["failed"], ...window }))}>See failed runs in this range</InlineLink>
        </span>
      )}>
        Runs found by {base.issue ? "issue" : "the steps they called"} come from analytics, which isn't available right now.
        Failed runs still list from their sessions.
      </DrawerMessage>
    );
  } else if (failedToLoad) {
    body = <DrawerMessage title="Couldn't load these runs" action={<RetryButton onClick={() => void list.reload()} />}>Something went wrong on our side. Try again in a moment.</DrawerMessage>;
  } else if (list.loading && !list.runs.length) {
    body = <DrawerSkeleton />;
  } else if (!list.runs.length) {
    body = filtered
      ? <DrawerMessage action={!allTotal && <InlineLink onClick={() => setUi({ shown: PAGE })}>Clear filters</InlineLink>}>No runs match these filters.</DrawerMessage>
      : <p className="text-muted-foreground text-[13px]/5">Nothing matched {whenPhrase(window)}. Pick a longer range on Home to look further back.</p>;
  } else {
    body = (
      <RunTable runs={list.runs} name="person" reason={base.issue ? "unfailed" : "all"} total={total}
        agentColumn={scopedAgent === undefined} statusColumn={base.status?.length !== 1}
        dayHeaders={localDay(window.since) !== localDay(window.until - 1)}
        onMore={() => setUi(old => ({ ...old, shown: old.shown + PAGE }))} />
    );
  }

  return (
    <ObsDrawer title={title}
      status={issue && <span className="text-muted-foreground text-[13px]/5">Issue · {issue}</span>}
      meta={base.status ? undefined : all.data ? breakdown(all.data) : all.loading ? <MetaSkeleton /> : undefined}
      actions={unavailable || allTotal === 0 ? undefined : <CopyAsPrompt prompt={prompt} />}>
      {(allTotal ?? 0) > 0 && !unavailable && (
        <div className="mb-3 flex min-h-8 items-center gap-2">
          <span className="text-muted-foreground mr-auto text-[13px]/5">
            {filtered && total !== undefined
              ? <>{formatCount(total)} {total === 1 ? "run" : "runs"} <span aria-hidden="true" className="text-muted-foreground/60 px-1">·</span> <InlineLink onClick={() => setUi({ shown: PAGE })}>Clear filters</InlineLink></>
              : "Newest first"}
          </span>
          {!base.status && <StatusMenu value={ui.status} counts={byStatus.data} onChange={next => setUi(old => ({ ...old, status: next, shown: PAGE }))} />}
          {scopedAgent === undefined && (
            <AgentMenu value={ui.agent} filter={scoped} recorded={recorded} status={status ? [...status] : undefined}
              onChange={next => setUi(old => ({ ...old, agent: next, shown: PAGE }))} />
          )}
        </div>
      )}
      {body}
    </ObsDrawer>
  );
}

/** Counts by status for a filter, from the run summary or the warehouse. */
function useCounts(filter: RunsFilter & Bounds, recorded: boolean, extra: { agent?: string }, enabled = true) {
  const summary = useRead(summarizeRuns, { ...indexQuery({ ...filter, ...extra }), groupBy: "model" as const }, {}, enabled && !recorded);
  const warehouse = useRecordedRuns(enabled && recorded ? { ...recordedQuery({ ...filter, ...extra }), limit: 1 } : undefined);
  if (recorded) {
    const data = warehouse.data && {
      total: Object.values(warehouse.data.byStatus).reduce((a, b) => a + b, 0),
      failed: warehouse.data.byStatus.failed, completed: warehouse.data.byStatus.completed, cancelled: warehouse.data.byStatus.cancelled,
    } satisfies Counts;
    return { data, loading: warehouse.loading, truncated: !!warehouse.data?.truncated };
  }
  const t = summary.data?.totals;
  const data = t && { total: t.runs, failed: t.failed, completed: t.completed, cancelled: t.cancelled, active: t.active } satisfies Counts;
  return { data, loading: summary.loading, truncated: !!summary.data?.truncated };
}

/** "141 failed · 2 completed", or "All 143 failed", always in the menu's order. */
function breakdown(counts: Counts) {
  const parts = (Object.keys(STATUSES) as StatusKey[])
    .map(key => [key, counts[key] ?? 0] as const)
    .filter(([, n]) => n > 0);
  if (!parts.length) return undefined;
  const word = (key: StatusKey) => STATUSES[key].label.toLowerCase();
  if (parts.length === 1) return counts.total === 1 ? `It ${word(parts[0][0]) === "in progress" ? "is in progress" : word(parts[0][0])}` : `All ${formatCount(counts.total)} ${word(parts[0][0])}`;
  return parts.map(([key, n]) => `${formatCount(n)} ${word(key)}`).join(" · ");
}

/** "143 runs in the last 7 days", "12 runs called create_refund today so far". The filter names what the runs share. */
export function runsTitle(filter: RunsFilter, n: number | undefined, window: Bounds, truncated = false) {
  // Before the count arrives (or when it can't), the title still names what the runs share.
  const runs = (noun = "run") => n === undefined || n === 0
    ? (n === 0 ? "No " + noun : noun.charAt(0).toUpperCase() + noun.slice(1)) + "s"
    : `${formatCount(n)}${truncated ? "+" : ""} ${n === 1 ? noun : noun + "s"}`;
  const when = whenPhrase(window);
  const on = filter.agent ? ` on ${filter.agent}` : "";
  const failedOnly = filter.status?.length === 1 && filter.status[0] === "failed";
  if (filter.calledTool) return `${runs()} called ${filter.calledTool} ${when}${on}`;
  if (filter.issue) return `${runs()} ${when}${on}`;
  if (filter.tool) return `${runs()} where ${filter.tool} failed ${when}${on}`;
  if (filter.goal && filter.goalHit === false) return `${runs()} didn't reach ${filter.goal} ${when}${on}`;
  if (filter.goal && filter.goalHit) return `${runs()} reached ${filter.goal} ${when}${on}`;
  if (filter.model) return `${runs()} used ${short(filter.model)} ${when}${on}`;
  if (filter.configHash) return `${runs()} on ${filter.agent ? `${filter.agent} ` : ""}version ${filter.configHash.slice(0, 7)} ${when}`;
  if (filter.errorCategory && categoryWords[filter.errorCategory]) return `${runs("failed run")} ${when}${on}: ${categoryWords[filter.errorCategory].toLowerCase()}`;
  if (filter.errorCode) return `${runs("run")} failed with ${filter.errorCode} ${when}${on}`;
  if (failedOnly) return `${runs("failed run")} ${when}${on}`;
  if (filter.status?.length === 1 && filter.status[0] === "completed") return `${runs("completed run")} ${when}${on}`;
  if (filter.status?.length === 1 && filter.status[0] === "cancelled") return `${runs("stopped run")} ${when}${on}`;
  if (filter.session) return `${runs()} in this session ${when}`;
  return `${runs()} ${when}${on}`;
}

/** An issue's list names its issue above the title. Issues come from analytics; without it the line is left out. */
function useIssueName(key: string | undefined, window: Bounds) {
  const issues = useRead(listIssues, { ...window, limit: 200 }, {}, !!key);
  const issue = key ? issues.data?.issues.find(i => i.key === key) : undefined;
  if (!issue) return undefined;
  const name = issue.sampleSummary || [issue.toolName, issue.category.replaceAll("_", " ")].filter(Boolean).join(" ");
  const people = issue.affectedPeople ? `${formatCount(issue.affectedPeople)} ${issue.affectedPeople === 1 ? "person" : "people"}` : "";
  const first = warehouseTimestamp(issue.firstSeen);
  return [name, people, first !== null && `first seen ${formatDayLabel(first)}`].filter(Boolean).join(" · ");
}

/** The filter in plain words for a pasted prompt, so the assistant reads exactly these runs. */
function filterWords(filter: RunsFilter) {
  const words = [
    filter.issue && `issue ${filter.issue}`, filter.session && `session ${filter.session}`,
    filter.personId && `person ${filter.personId}`, filter.actor && `actor ${filter.actor}`,
    filter.configHash && `config hash ${filter.configHash}`, filter.errorLayer && `error layer ${filter.errorLayer}`,
    filter.errorCode && `error code ${filter.errorCode}`, filter.errorCategory && `error category ${filter.errorCategory}`,
  ].filter(Boolean);
  return words.length ? `; ${words.join(", ")}` : "";
}

function MenuButton({ label, set }: { label: string; set: boolean }) {
  return (
    <DropdownMenuTrigger render={<Button variant="outline" size="sm" className={cn("font-normal data-popup-open:border-strong", set && "border-foreground")} />}>
      <span className="max-w-36 truncate">{label}</span>
      <ChevronDown className="text-muted-foreground size-3.5" />
    </DropdownMenuTrigger>
  );
}

function Count({ n }: { n?: number }) {
  return n === undefined ? null : <span className="text-muted-foreground ml-auto pl-6 tabular-nums">{formatCount(n)}</span>;
}

function StatusMenu({ value, counts, onChange }: { value?: StatusKey; counts?: Counts; onChange: (next?: StatusKey) => void }) {
  const keys = (Object.keys(STATUSES) as StatusKey[]).filter(key => key === value || !counts || (counts[key] ?? 0) > 0);
  // A menu with one choice filters nothing.
  if (!value && counts && keys.length < 2) return null;
  return (
    <DropdownMenu>
      <MenuButton label={value ? STATUSES[value].label : "All statuses"} set={!!value} />
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuRadioGroup value={value ?? ""} onValueChange={next => onChange((next as StatusKey) || undefined)}>
          <FilterRadioItem value=""><span className="flex w-full">All statuses<Count n={counts?.total} /></span></FilterRadioItem>
          <DropdownMenuSeparator />
          {keys.map(key => (
            <FilterRadioItem key={key} value={key}><span className="flex w-full">{STATUSES[key].label}<Count n={counts?.[key]} /></span></FilterRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Agent counts follow the status filter; they're read when the menu opens. */
function AgentMenu({ value, filter, recorded, status, onChange }: {
  value?: string; filter: RunsFilter & Bounds; recorded: boolean; status?: RunStatus[]; onChange: (next?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const agents = useAgents();
  const slugs = (agents.data ?? []).map(a => a.slug).sort((a, b) => a.localeCompare(b, "en-US"));
  const warehouse = useRecordedRuns(recorded && open
    ? { ...recordedQuery(filter), status: status as ("completed" | "failed" | "cancelled")[] | undefined, limit: 1 } : undefined);
  const index = useRead(agentCounts, { filter, status, slugs }, {}, !recorded && open && slugs.length > 0);
  const counts = recorded ? warehouse.data?.byAgent : index.data;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : undefined;
  const shown = slugs.filter(slug => slug === value || !counts || (counts[slug] ?? 0) > 0);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <MenuButton label={value ?? "All agents"} set={value !== undefined} />
      <DropdownMenuContent align="end" className="max-h-[min(17rem,var(--available-height))] min-w-48 overflow-y-auto">
        <DropdownMenuRadioGroup value={value ?? ""} onValueChange={next => onChange((next as string) || undefined)}>
          <FilterRadioItem value=""><span className="flex w-full">All agents<Count n={total} /></span></FilterRadioItem>
          {shown.length > 0 && <DropdownMenuSeparator />}
          {shown.map(slug => (
            <FilterRadioItem key={slug} value={slug}><span className="flex w-full min-w-0"><span className="truncate">{slug}</span><Count n={counts?.[slug] ?? (counts ? 0 : undefined)} /></span></FilterRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

async function agentCounts({ filter, status, slugs }: { filter: RunsFilter & Bounds; status?: RunStatus[]; slugs: string[] }, signal?: AbortSignal) {
  const entries = await Promise.all(slugs.map(async slug => {
    const summary = await summarizeRuns({ ...indexQuery({ ...filter, agent: slug }), status, groupBy: "model" }, signal);
    return [slug, summary.totals.runs] as const;
  }));
  return Object.fromEntries(entries) as Record<string, number>;
}
