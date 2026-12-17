import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { FilterRadioItem } from "@/components/obs/filter-radio-item";
import { InlineLink } from "@/components/obs/inline-link";
import { IssueTable, periodLabel, rangeWords, runsLabel } from "@/components/obs/issue-table";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useIssueList } from "@/lib/client/issues";
import type { HomeState } from "@/lib/home-state";
import { SORTS, sortIssues, type IssueKind, type IssueSort } from "@/lib/issue-model";
import { formatCount, formatElapsed } from "@/lib/time-words";
import { FailedRunsCard } from "./issues/failed-chart";
import { useFailedRuns } from "./issues/failed-runs";
import { OneOffs } from "./issues/one-offs";
import { IssuesWorth } from "./issues/worth";

const KINDS: IssueKind[] = ["Tool error", "Model error", "Runtime error", "Delivery error", "Refused", "API error", "Queued"];
type Filters = { kind?: IssueKind; silent: boolean; sort: IssueSort };
const defaults: Filters = { silent: false, sort: "Recommended" };

function Menu<T extends string>({ label, value, options, onChange, align = "start" }: {
  label: ReactNode; value: T; options: { value: T; label: string }[][]; onChange: (value: T) => void; align?: "start" | "end";
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="data-popup-open:border-strong font-normal" />}>
        {label}<ChevronDown className="text-muted-foreground size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-44">
        <DropdownMenuRadioGroup value={value} onValueChange={next => onChange(next as T)}>
          {options.map((group, i) => [
            i > 0 && <DropdownMenuSeparator key={"rule" + i} />,
            ...group.map(option => <FilterRadioItem key={option.value} value={option.value}>{option.label}</FilterRadioItem>),
          ])}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Panel({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="px-6 py-6">
      <h2 className="text-[15px]/[22px] font-semibold">{title}</h2>
      {children}
    </div>
  );
}

/** `hold` keeps the loading rows up while the rest of the tab decides whether there were any runs at all. */
function IssueList({ state, hold }: { state: HomeState; hold?: boolean }) {
  const list = useIssueList({ days: state.window.days, agent: state.agent, pickedDay: state.day });
  // Filters belong to a range and agent; switching either starts over.
  const scope = `${state.range} ${state.agent ?? ""}`;
  const [saved, setSaved] = useState({ scope, ...defaults });
  const filters: Filters = saved.scope === scope ? saved : defaults;
  const set = (next: Partial<Filters>) => setSaved({ ...filters, ...next, scope });

  if (list.error) {
    return (
      <div className="bg-card mt-6 border">
        {list.unavailable ? (
          <Panel title="Issues can't load right now">
            <p className="text-muted-foreground mt-1 max-w-[600px] text-sm/5">
              They come from the analytics store, which isn't answering. The totals above are current.
            </p>
            <Button variant="outline" size="sm" className="mt-4" onClick={list.reload}>Try again</Button>
          </Panel>
        ) : (
          <Panel title="We couldn't load issues">
            <Button variant="outline" size="sm" className="mt-4" onClick={list.reload}>Try again</Button>
          </Panel>
        )}
      </div>
    );
  }

  const data = hold ? undefined : list.data;
  const oneOffs = data && <OneOffs key={`${scope} ${state.day}`} oneOffs={data.oneOffs} state={state} />;
  if (data && !data.issues.length) {
    return (
      <div className="bg-card mt-6 border">
        <Panel title={`No issues ${rangeWords(state.range, state.day)}`}>
          <p className="text-muted-foreground mt-1 max-w-[560px] text-sm/5">
            When a failure repeats or runs wait for a free slot, it shows up here, grouped by cause, with how many people
            it reached.
          </p>
        </Panel>
        {oneOffs}
      </div>
    );
  }

  const issues = data?.issues ?? [];
  const kinds = KINDS.filter(kind => issues.some(issue => issue.kind === kind));
  const ofKind = filters.kind ? issues.filter(issue => issue.kind === filters.kind) : issues;
  const silent = ofKind.filter(issue => issue.silent).length;
  const rows = data && sortIssues(filters.silent ? ofKind.filter(issue => issue.silent) : ofKind, filters.sort);
  const lag = data?.freshnessLagMs;
  const notes = [
    data?.truncated && "Showing the 500 causes with the most runs.",
    lag != null && lag > 600_000 && `Issues can be up to ${formatElapsed(lag)} behind your runs right now.`,
  ].filter(Boolean);
  return (
    <section aria-label="Issues" className="mt-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* The Unresolved / Resolved / Ignored control goes first here once the API stores issue state. */}
        <Menu label={filters.kind ?? "All kinds"} value={filters.kind ?? ""}
          options={[[{ value: "", label: "All kinds" }], kinds.map(kind => ({ value: kind, label: kind }))].filter(group => group.length)}
          onChange={kind => set({ kind: (kind || undefined) as IssueKind | undefined })} />
        <div className="flex items-center gap-2">
          <Switch id="issues-silent" checked={filters.silent} onCheckedChange={checked => set({ silent: checked })} />
          <Label htmlFor="issues-silent" className="cursor-pointer text-[13px]/5 font-normal">
            Silent failures{" "}{data && <span className="text-muted-foreground tabular-nums">{formatCount(silent)}</span>}
          </Label>
        </div>
        <div className="ml-auto">
          <Menu align="end" label={<><span className="text-muted-foreground">Sort</span>{filters.sort}</>} value={filters.sort}
            options={[(Object.keys(SORTS) as IssueSort[]).map(sort => ({ value: sort, label: sort }))]}
            onChange={sort => set({ sort })} />
        </div>
      </div>
      <p className="text-muted-foreground mt-2.5 mb-3 text-[13px]/[18px]">
        {filters.silent
          ? "Silent failures: runs that finished while something went wrong. They count as successes, so they never show up as failed runs."
          : `Sorted by ${filters.sort.toLowerCase()}: ${SORTS[filters.sort]}`}
      </p>
      <IssueTable issues={rows} periodLabel={periodLabel(state.range)} runsLabel={runsLabel(state.day)} silentOnly={filters.silent}
        footer={rows?.length && !filters.silent ? oneOffs : undefined}
        empty={
          <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm/5">
            No issues match these filters.
            <span className="text-[13px]/5"><InlineLink onClick={() => set({ kind: undefined, silent: false })}>Clear filters</InlineLink></span>
          </div>
        } />
      {notes.length > 0 && <p className="text-muted-foreground mt-2 text-xs/4">{notes.join(" ")}</p>}
    </section>
  );
}

export function IssuesTab({ state }: { state: HomeState }) {
  const failed = useFailedRuns(state);
  const list = useIssueList({ days: state.window.days, agent: state.agent, pickedDay: state.day });
  const [highlight, setHighlight] = useState<string[]>();
  const runs = failed.figures.data?.all?.runs;
  const nothing = list.data && !list.data.issues.length && !list.data.oneOffs.length;
  if (runs === 0 && nothing) {
    return (
      <div className="pb-12">
        <div className="bg-card border">
          <Panel title={`No runs ${rangeWords(state.range, state.day)}`}>
            <p className="text-muted-foreground mt-1 max-w-[560px] text-sm/5">
              When your agents run, failures that repeat show up here, grouped by cause.
            </p>
          </Panel>
        </div>
      </div>
    );
  }
  // One half already says there were no runs: keep loading until the other half agrees or doesn't.
  const hold = (runs === 0 && list.loading) || (!!nothing && failed.figures.loading);
  return (
    <div className="pb-12">
      <FailedRunsCard state={state} highlight={highlight}
        failed={hold ? { ...failed, loading: true, figures: { ...failed.figures, loading: true } } : failed} />
      {/* Wait for the issues, so a row doesn't change its words and action once they arrive. */}
      {!list.loading && <IssuesWorth state={state} failed={failed} list={list.data} onHighlight={setHighlight} />}
      <IssueList state={state} hold={hold} />
    </div>
  );
}
