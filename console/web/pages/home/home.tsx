import { createContext, Suspense, useContext, useLayoutEffect, useRef, useState, type Ref } from "react";
import { CalendarDays, ChevronDown, X } from "lucide-react";
import { useMcpConnect } from "@/components/mcp-connect";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { FilterRadioItem } from "@/components/obs/filter-radio-item";
import { InlineLink } from "@/components/obs/inline-link";
import { LinkTabs, PageHeader } from "@/components/page-header";
import { PageSpinner } from "@/components/page-spinner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAgents } from "@/lib/client/agents";
import { useIssueCount } from "@/lib/client/issues";
import { ranges, rangeWindow, useHomeState, type HomeState, type Range } from "@/lib/home-state";
import { HOME_TABS, type HomeTab } from "@/lib/nav";
import { formatDayLabel, formatDayRange } from "@/lib/time-words";
import { lazyNamed } from "@/lib/utils";

const tabs = {
  overview: lazyNamed(() => import("./overview"), "OverviewTab"),
  usage: lazyNamed(() => import("./usage"), "UsageTab"),
  spend: lazyNamed(() => import("./spend"), "SpendTab"),
  issues: lazyNamed(() => import("./issues"), "IssuesTab"),
  outcomes: lazyNamed(() => import("./outcomes"), "OutcomesTab"),
};

const asks: Record<HomeTab, string> = {
  overview: "Summarize what my agents did, who they helped, what it cost and what went wrong, and tell me the one thing to fix first.",
  usage: "Break down runs by agent, person and tool, and point out anything unusual.",
  spend: "Break down spend by model, agent, person and tool, explain the wasted spend, and tell me whether I'll stay inside my budget.",
  issues: "Go through the open issues, most important first, with the cause and a fix for each.",
  outcomes: "Show how often goal tries reached their goal, which goals slipped, and why.",
};
const agentAsks: Partial<Record<HomeTab, string>> = {
  usage: "Break down its runs by person and tool, and point out anything unusual.",
  spend: "Break down its spend by model, person and tool, explain the wasted spend, and tell me how much of my budget it uses.",
};
const AskContext = createContext<((text?: string) => void) | undefined>(undefined);

export function useHomePromptAsk(text: string | undefined) {
  const setAsk = useContext(AskContext);
  useLayoutEffect(() => {
    setAsk?.(text);
    return () => setAsk?.(undefined);
  }, [setAsk, text]);
}

function homePrompt({ tab, range, agent, day, window }: HomeState, team?: string, ask?: string) {
  // formatDayRange already includes both years for a span across New Year.
  const year = window.days[0].slice(0, 4);
  const dates = window.days.at(-1)!.startsWith(year) ? `${window.dates}, ${year}` : window.dates;
  const period = `${range === "today" ? "" : "the "}${window.label.toLowerCase()} (${dates})`;
  const scope = (agent ?? "all agents") + (day ? ", only " + formatDayRange(day, day) : "");
  const question = ask ?? (agent ? agentAsks[tab] : undefined) ?? asks[tab];
  return `Use the camelRun MCP server to look at ${team || "my camelRun account"}, ${period}, ${scope}. ${question}`;
}

type MenuProps = { state: HomeState; trigger: Ref<HTMLButtonElement> };

function RangeMenu({ state, trigger }: MenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger ref={trigger} render={<Button variant="outline" className="min-w-[150px] justify-between data-popup-open:border-strong" />}>
        <CalendarDays />{state.window.label}<ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[212px]">
        <DropdownMenuRadioGroup value={state.range} onValueChange={value => state.setRange(value as Range)}>
          {ranges.map(range => {
            const { label, dates } = rangeWindow(range, Date.now());
            return (
              <FilterRadioItem key={range} value={range} className="py-2">
                <span className="flex flex-col">
                  <span className="font-medium">{label}</span>
                  <span className="text-muted-foreground">{dates}</span>
                </span>
              </FilterRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AgentMenu({ state, trigger }: MenuProps) {
  const { data, error, loading } = useAgents();
  const slugs = !loading && !error && data ? data.map(a => a.slug).sort((a, b) => a.localeCompare(b, "en-US")) : [];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger ref={trigger} render={<Button variant="outline" className="data-popup-open:border-strong" />}>
        <span className="max-w-40 truncate">{state.agent ?? "All agents"}</span><ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[min(17rem,var(--available-height))] max-w-[calc(100vw-2rem)] overflow-y-auto">
        <DropdownMenuRadioGroup value={state.agent ?? ""} onValueChange={value => state.setAgent((value as string) || undefined)}>
          <FilterRadioItem value="">All agents</FilterRadioItem>
          {slugs.length > 0 && <DropdownMenuSeparator />}
          {slugs.map(slug => <FilterRadioItem key={slug} value={slug}><span className="truncate">{slug}</span></FilterRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function HomePage({ team }: { team?: string }) {
  const state = useHomeState();
  const [ask, setAsk] = useState<string>();
  const { data: count, error, loading } = useIssueCount(state.window, state.agent);
  const connect = useMcpConnect();
  const prompt = homePrompt(state, team, ask);
  const rangeTrigger = useRef<HTMLButtonElement>(null);
  const agentTrigger = useRef<HTMLButtonElement>(null);
  const Tab = tabs[state.tab];
  const filters = { day: state.day && formatDayLabel(state.day), agent: state.agent };
  const filtered = filters.day || filters.agent;
  return (
    <>
      <PageHeader
        title="Home"
        description="What your agents did, who they helped, what it cost and what went wrong."
        className="sm:max-md:flex-col"
        actions={<>
          <RangeMenu state={state} trigger={rangeTrigger} />
          <AgentMenu state={state} trigger={agentTrigger} />
          <CopyAsPrompt prompt={prompt} />
        </>}
      />
      <LinkTabs label="Home" className={filtered ? "mb-4" : undefined}
        items={(Object.keys(HOME_TABS) as HomeTab[]).map(tab => ({
          to: state.hrefFor(tab), active: state.tab === tab, label: HOME_TABS[tab],
          marker: tab === "issues" && !loading && !error && count !== undefined
            ? <span className="text-placeholder ml-1.5 font-normal tabular-nums">{count}</span> : undefined,
        }))}
        end={
          <div className="text-muted-foreground hidden items-center gap-2 text-[13px]/5 whitespace-nowrap xl:flex">
            Ask about this data from Claude Code, Codex or another tool<span>·</span>
            <InlineLink onClick={() => connect?.open({ prompt })}>Connect</InlineLink>
          </div>
        }
      />
      {filtered && (
        <div className="mb-6 flex flex-wrap gap-2">
          {(["day", "agent"] as const).map(key => filters[key] && (
            <Button key={key} size="sm" variant="outline" className="bg-card dark:bg-card max-w-full font-normal"
              aria-label={`Clear ${filters[key]}`} onClick={event => {
                const next = event.currentTarget.nextElementSibling;
                const trigger = key === "day" ? rangeTrigger : agentTrigger;
                (next instanceof HTMLButtonElement ? next : trigger.current)?.focus();
                state.clear(key);
              }}>
              <span className="truncate">Showing {filters[key]}</span><X className="size-3" />
            </Button>
          ))}
        </div>
      )}
      <AskContext value={setAsk}>
        <Suspense fallback={<PageSpinner />}><Tab state={state} /></Suspense>
      </AskContext>
    </>
  );
}
