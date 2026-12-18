import { useLayoutEffect, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { FilterRadioItem } from "@/components/obs/filter-radio-item";
import { InlineLink } from "@/components/obs/inline-link";
import { StatusMark } from "@/components/obs/status-dot";
import { markTool, Parts } from "@/components/obs/issue-table";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAgents } from "@/lib/client/agents";
import { isAnalyticsUnavailable } from "@/lib/client/analytics";
import { useIssueList } from "@/lib/client/issues";
import { useMe } from "@/lib/client/me";
import { useRead } from "@/lib/client/request";
import { summarizeRuns, useRecordedRuns, useRunList } from "@/lib/client/runs";
import type { Bounds, RunStatus } from "@/lib/client/types";
import { useHomeState } from "@/lib/home-state";
import { formatCount, formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { endedAgents, endedRows, endedTotals, type EndedFilter } from "@/pages/home/ended";
import { categoryWords } from "./run-list";
import { RunTable } from "./run-table";
import { indexQuery, isRecorded, openEndedRuns, parseRunsFilter, recordedQuery, type RunsFilter } from "./runs-filter";
import {
  DrawerMessage, DrawerSkeleton, localDay, MetaSkeleton, promptDates, promptLead, RetryButton, useDrawerWindow, useReturnToPlace, whenPhrase,
} from "./shared";

/** The status menu's choices. "In progress" covers every run that hasn't ended. A handed-off run is a completed run a
 *  handoff ended, so Completed leaves those out wherever the list can tell them apart. */
const STATUSES = {
  completed: { label: "Completed", statuses: ["completed"] },
  handedOff: { label: "Handed off", statuses: ["completed"] },
  failed: { label: "Failed", statuses: ["failed"] },
  cancelled: { label: "Stopped", statuses: ["cancelled"] },
  active: { label: "In progress", statuses: ["queued", "running", "input_required"] },
} as const satisfies Record<string, { label: string; statuses: readonly RunStatus[] }>;
type StatusKey = keyof typeof STATUSES;
/** `handedOff` is undefined when the API can't say: then Completed counts every completed run. */
type Counts = Partial<Record<StatusKey, number>> & { total: number };
type Ui = { status?: StatusKey; agent?: string; shown: number };
const PAGE = 25;
const short = (model: string) => model.replace(/^[^/]+\//, "");

function readEndedList({ query, shown }: { query: EndedFilter; shown: number }, signal?: AbortSignal) {
  return endedRows(query, shown, signal);
}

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
  // Whole-list counts for the header, and cross-filtered counts for the menus.
  const all = useCounts(scoped, recorded, {});
  const agent = ui.agent ?? base.agent;
  const agentOnly = useCounts(scoped, recorded, { agent }, ui.agent !== undefined);
  const byStatus = ui.agent !== undefined ? agentOnly : all;
  // A merged Completed count also opens the handed-off rows.
  const split = !base.ended || byStatus.data?.handedOff !== undefined;
  const handedOff = ui.status === "handedOff" ? true : ui.status === "completed" && split ? false : base.handedOff;
  const indexed = useRunList(recorded
    ? { kind: "recorded", query: { ...recordedQuery(scoped), agent, status: status as ("completed" | "failed" | "cancelled")[] | undefined } }
    : { kind: "index", query: { ...indexQuery(scoped), agent, status: status ? [...status] : undefined, handedOff } }, ui.shown, !base.ended);
  const ended = useRead(readEndedList, {
    query: { ...scoped, agent, status: status && [...status], handedOff }, shown: ui.shown,
  }, {}, !!base.ended);
  const counts: Counts | undefined = byStatus.data;
  const list = base.ended ? {
    ...ended, runs: ended.data ?? [], total: ui.status ? counts?.[ui.status] : counts?.total,
  } : indexed;
  const team = useMe().data?.name;

  const total = list.total;
  const allTotal = all.data?.total;
  const title = runsTitle(base, allTotal, window, all.truncated);
  // Tool names, error codes and models in the title are identifiers, in Geist Mono.
  const identifier = base.calledTool ?? base.tool ?? base.errorCode ?? (base.model && short(base.model));
  const issue = useIssueName(base.issue);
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
          <InlineLink onClick={() => openEndedRuns({ status: ["failed"], ...window, agent: base.agent })}>See failed runs in this range</InlineLink>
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
        agentColumn={scopedAgent === undefined} statusColumn={base.status?.length !== 1 && base.handedOff !== true}
        dayHeaders={localDay(window.since) !== localDay(window.until - 1)}
        onMore={() => setUi(old => ({ ...old, shown: old.shown + PAGE }))} />
    );
  }

  // A handoff list says what a handoff is; other lists break their runs down by how they ended.
  const handoffTool = useHandoffTool(base.agent);
  const meta = base.handedOff === true ? handoffWords(allTotal, all.people, handoffTool)
    : base.status ? undefined : all.data ? breakdown(all.data) : all.loading ? <MetaSkeleton /> : undefined;
  return (
    <ObsDrawer titleText={title} title={identifier ? markTool(title, identifier).map((part, i) => part.code
      ? <code key={i} className="font-mono text-[0.9em]">{part.text}</code> : <span key={i}>{part.text}</span>) : title}
      status={issue && <span className="text-muted-foreground text-[13px]/5">Issue · {issue}</span>}
      meta={meta}
      actions={unavailable || allTotal === 0 ? undefined : <CopyAsPrompt prompt={prompt} />}>
      {(allTotal ?? 0) > 0 && !unavailable && (
        <div className="mb-3 flex min-h-8 items-center gap-2">
          <span className="text-muted-foreground mr-auto text-[13px]/5">
            {filtered && total !== undefined
              ? <>
                  {formatCount(total)} {total === 1 ? "run" : "runs"}
                  {/* Handed off chosen here reads as it does opened from How runs ended. */}
                  {ui.status === "handedOff" && !!byStatus.handedOffPeople
                    && <> · {formatCount(byStatus.handedOffPeople)} {byStatus.handedOffPeople === 1 ? "person" : "people"} passed to your team</>}
                  <span aria-hidden="true" className="text-muted-foreground/60 px-1">·</span> <InlineLink onClick={() => setUi({ shown: PAGE })}>Clear filters</InlineLink>
                </>
              : "Newest first"}
          </span>
          {!base.status && base.handedOff === undefined && (
            <StatusMenu value={ui.status} counts={byStatus.data} recorded={recorded}
              onChange={next => setUi(old => ({ ...old, status: next, shown: PAGE }))} />
          )}
          {scopedAgent === undefined && (
            <AgentMenu value={ui.agent} filter={{ ...scoped, handedOff }} recorded={recorded} status={status ? [...status] : undefined}
              onChange={next => setUi(old => ({ ...old, agent: next, shown: PAGE }))} />
          )}
        </div>
      )}
      {body}
    </ObsDrawer>
  );
}

/** Counts by status for a filter, from the run summary or the warehouse. Handed off is counted only when the API
 *  echoes the handoff filter back, so an API that ignores it never passes all its runs off as handed off. */
function useCounts(filter: RunsFilter & Bounds, recorded: boolean, extra: { agent?: string }, enabled = true) {
  const query = { ...indexQuery({ ...filter, ...extra }), groupBy: "model" as const };
  const summary = useRead(summarizeRuns, query, {}, enabled && !recorded && !filter.ended);
  const handoffs = useRead(summarizeRuns, { ...query, handedOff: true }, {}, enabled && !recorded && !filter.ended && filter.handedOff === undefined);
  const warehouse = useRecordedRuns(enabled && recorded ? { ...recordedQuery({ ...filter, ...extra }), limit: 1 } : undefined);
  const ended = useRead(endedTotals, { ...filter, ...extra }, {}, enabled && !!filter.ended);
  if (filter.ended) {
    const t = ended.data;
    const data = t && {
      total: t.runs, failed: t.failed, cancelled: t.cancelled, completed: t.completed - (t.handedOff ?? 0), handedOff: t.handedOff,
    } satisfies Counts;
    return { data, people: t?.people, handedOffPeople: t?.handedOffPeople, loading: ended.loading, truncated: false };
  }
  if (recorded) {
    const w = warehouse.data;
    const handedOff = w?.handedOff;
    const data = w && {
      total: Object.values(w.byStatus).reduce((a, b) => a + b, 0), failed: w.byStatus.failed, cancelled: w.byStatus.cancelled,
      completed: w.byStatus.completed - (handedOff ?? 0), handedOff,
    } satisfies Counts;
    return { data, people: undefined, handedOffPeople: undefined, loading: warehouse.loading, truncated: !!w?.truncated };
  }
  // Until the handoff count settles, counts wait, so Completed never shows handoffs folded in and then splits.
  const t = handoffs.loading ? undefined : summary.data?.totals;
  const echoed = handoffs.data?.scope.filters.handedOff === true;
  // Until the handoff count arrives (or when it can't), Completed holds every completed run.
  const handedOff = echoed ? handoffs.data!.totals.runs : undefined;
  const data = t && {
    total: t.runs, failed: t.failed, completed: t.completed - (handedOff ?? 0), handedOff, cancelled: t.cancelled, active: t.active,
  } satisfies Counts;
  // Distinct people are known only when the summary read every run.
  const people = summary.data && !summary.data.truncated ? summary.data.counts.distinctPeople : undefined;
  const handedOffPeople = echoed && !handoffs.data!.truncated ? handoffs.data!.counts.distinctPeople : undefined;
  return {
    data, people, handedOffPeople, loading: summary.loading || handoffs.loading,
    truncated: !!summary.data?.truncated || !!(echoed && handoffs.data?.truncated),
  };
}

/** The one handoff tool the agents in scope share, to name it; undefined when there are none or several. */
function useHandoffTool(agent?: string) {
  const agents = useAgents();
  const tools = new Set((agents.data ?? []).filter(a => !agent || a.slug === agent).flatMap(a => a.config.handoffTools ?? []));
  return tools.size === 1 ? [...tools][0] : undefined;
}

/** What a handoff list holds: who was passed to the team, and how. */
function handoffWords(total: number | undefined, people: number | undefined, tool: string | undefined) {
  const how = tool ? <>a call to <code className="font-mono text-xs/5">{tool}</code></> : "the agent's handoff tool";
  if (total === 0) return <>A run is handed off when it ends with {how}, which passes the person to your team.</>;
  if (people) return <>{formatCount(people)} {people === 1 ? "person was" : "people were"} passed to your team with {how}.</>;
  return <>Each ended with {how}, which passed the person to your team.</>;
}

/** Statuses with the most runs first, as mock F's "141 failed · 2 handed off"; ties keep How runs ended's order. */
function byCount(counts?: Counts): StatusKey[] {
  const keys = Object.keys(STATUSES) as StatusKey[];
  return counts ? keys.toSorted((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0)) : keys;
}

/** "141 failed · 2 handed off", or "All 143 failed": most first, as in mock F. */
function breakdown(counts: Counts) {
  const parts = byCount(counts).map(key => [key, counts[key] ?? 0] as const).filter(([, n]) => n > 0);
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
  if (filter.handedOff === true) return `${runs()} handed off ${when}${on}`;
  if (failedOnly) return `${runs("failed run")} ${when}${on}`;
  if (filter.status?.length === 1 && filter.status[0] === "completed") return `${runs("completed run")} ${when}${on}`;
  if (filter.status?.length === 1 && filter.status[0] === "cancelled") return `${runs("stopped run")} ${when}${on}`;
  if (filter.session) return `${runs()} in this session ${when}`;
  return `${runs()} ${when}${on}`;
}

/** An issue's list names its issue above the title, as Issues names it over Home's range (a picked day never renames
 *  it). A back link that already names the issue says it once. Without analytics the line is left out. */
function useIssueName(key: string | undefined) {
  const state = useHomeState();
  const list = useIssueList({ days: state.window.days, agent: state.agent });
  const issue = key && list.data ? list.data.issues.find(i => i.key === key) ?? list.data.oneOffs.find(i => i.key === key) : undefined;
  if (!issue || history.state?.previousDrawerTitle === issue.titleText) return undefined;
  return <><Parts parts={issue.title} /> · first seen {formatDayLabel(issue.firstSeen)}</>;
}

/** The filter in plain words for a pasted prompt, so the assistant reads exactly these runs. */
function filterWords(filter: RunsFilter) {
  const words = [
    filter.issue && `issue ${filter.issue}`, filter.session && `session ${filter.session}`,
    filter.personId && `person ${filter.personId}`, filter.actor && `actor ${filter.actor}`,
    filter.configHash && `config hash ${filter.configHash}`, filter.errorLayer && `error layer ${filter.errorLayer}`,
    filter.errorCode && `error code ${filter.errorCode}`, filter.errorCategory && `error category ${filter.errorCategory}`,
    filter.handedOff === false && "not handed off",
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

function StatusMenu({ value, counts, recorded, onChange }: {
  value?: StatusKey; counts?: Counts; recorded: boolean; onChange: (next?: StatusKey) => void;
}) {
  // Runs found in analytics can't be filtered by handoff, so their Completed choice says what it holds.
  const merged = recorded && (counts?.handedOff ?? 0) > 0;
  const label = (key: StatusKey) => key !== "completed" || !merged ? STATUSES[key].label
    : counts!.completed ? "Completed or handed off" : STATUSES.handedOff.label;
  const count = (key: StatusKey) => key === "completed" && merged ? (counts!.completed ?? 0) + counts!.handedOff! : counts?.[key];
  // How runs ended's order, so choices never move between lists; empty ones stay out.
  const keys = (Object.keys(STATUSES) as StatusKey[])
    .filter(key => !(recorded && key === "handedOff"))
    .filter(key => key === value || !counts || (count(key) ?? 0) > 0);
  // A Completed choice that holds only handoffs wears the handoff square.
  const tone = (key: StatusKey) => key === "failed" ? "error"
    : key === "handedOff" || (key === "completed" && merged && !counts!.completed) ? "handedOff" : "none";
  // A menu with one choice filters nothing.
  if (!value && counts && keys.length < 2) return null;
  return (
    <DropdownMenu>
      <MenuButton label={value ? label(value) : "All statuses"} set={!!value} />
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuRadioGroup value={value ?? ""} onValueChange={next => onChange((next as StatusKey) || undefined)}>
          <FilterRadioItem value=""><span className="flex w-full items-center gap-2"><StatusMark tone="none" />All statuses<Count n={counts?.total} /></span></FilterRadioItem>
          <DropdownMenuSeparator />
          {keys.map(key => (
            <FilterRadioItem key={key} value={key}>
              <span className="flex w-full items-center gap-2">
                {/* The same squares as the list, so the menu teaches them. */}
                <StatusMark tone={tone(key)} />
                {label(key)}<Count n={count(key)} />
              </span>
            </FilterRadioItem>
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
  if (filter.ended) return endedAgents({ ...filter, status }, signal);
  const entries = await Promise.all(slugs.map(async slug => {
    const summary = await summarizeRuns({ ...indexQuery({ ...filter, agent: slug }), status, groupBy: "model" }, signal);
    return [slug, summary.totals.runs] as const;
  }));
  return Object.fromEntries(entries) as Record<string, number>;
}
