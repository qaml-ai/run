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
import { cn, lazyNamed } from "@/lib/utils";
import { isUntitledAgent } from "@/pages/agents-next/untitled";
import { RenamedUntitled } from "./usage/queries";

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
  spend: "Break down spend by model, agent, person and tool, explain the wasted spend, and tell me whether I'll stay under my monthly cap.",
  issues: "Go through the open issues, most important first, with the cause and a fix for each.",
  outcomes: "Show what share of people reached a goal, which goals slipped, and why.",
};
const agentAsks: Record<HomeTab, string> = {
  overview: "Summarize what it did, who it helped, what it cost and what went wrong, and tell me the one thing to fix first.",
  usage: "Break down its runs by person and tool, and point out anything unusual.",
  spend: "Break down its spend by model, person and tool, explain the wasted spend, and tell me how much of my monthly cap it uses.",
  issues: "Go through its open issues, most important first, with the cause and a fix for each.",
  outcomes: "Show what share of its people reached a goal, which goals slipped, and why.",
};
const AskContext = createContext<((text?: string) => void) | undefined>(undefined);

export function useHomePromptAsk(text: string | undefined) {
  const setAsk = useContext(AskContext);
  useLayoutEffect(() => {
    setAsk?.(text);
    return () => setAsk?.(undefined);
  }, [setAsk, text]);
}

function homePrompt({ tab, range, day, window }: HomeState, agent?: string, team?: string, ask?: string) {
  // formatDayRange already includes both years for a span across New Year.
  const year = window.days[0].slice(0, 4);
  const dates = window.days.at(-1)!.startsWith(year) ? `${window.dates}, ${year}` : window.dates;
  const when = day ? `on ${formatDayRange(day, day)}, ${day.slice(0, 4)}`
    : `${range === "today" ? "" : "over the "}${window.label.toLowerCase()} (${dates})`;
  const scope = agent ? `only the ${JSON.stringify(agent)} agent` : "all agents";
  const question = ask ?? (agent ? agentAsks : asks)[tab];
  return `Use the camelRun MCP server to look at ${team || "my camelRun account"} ${when}, ${scope}. ${question}`;
}

type MenuProps = { state: HomeState; trigger: Ref<HTMLButtonElement> };

function RangeMenu({ state, trigger }: MenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger ref={trigger} render={<Button variant="outline" className="min-w-[150px] font-normal data-popup-open:border-strong" />}>
        <CalendarDays className="text-muted-foreground size-3.5" />{state.window.label}
        <ChevronDown className="text-muted-foreground ml-auto size-3.5" />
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

function AgentMenu({ state, trigger, slugs, missing }: MenuProps & { slugs: string[]; missing: boolean }) {
  // Untitled agents (one per session started without an agent) would bury the real ones; a link can still name one.
  return (
    <DropdownMenu>
      <DropdownMenuTrigger ref={trigger} render={<Button variant="outline" className="font-normal data-popup-open:border-strong" />}>
        <span className={cn("max-w-40 truncate", missing && "text-muted-foreground")}>{state.agent ?? "All agents"}</span>
        <ChevronDown className="text-muted-foreground size-3.5" />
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
  const agents = useAgents();
  const slugs = !agents.loading && !agents.error ? agents.data?.map(a => a.slug).sort((a, b) => a.localeCompare(b, "en-US")) : undefined;
  const missing = !!state.agent && !!slugs && !slugs.includes(state.agent);
  const menuSlugs = agents.data && slugs ? slugs.filter(slug => !agents.data!.some(a => a.slug === slug && isUntitledAgent(a))) : [];
  const { data: count, error, loading } = useIssueCount(state.window, state.agent);
  const connect = useMcpConnect();
  // Use the v2 definition slug grammar and a successful list read. The URL alone is untrusted.
  const agent = state.agent && /^[A-Za-z0-9_.-]{1,128}$/.test(state.agent) && slugs?.includes(state.agent) ? state.agent : undefined;
  const prompt = state.agent && !agent ? undefined : homePrompt(state, agent, team, ask);
  const rangeTrigger = useRef<HTMLButtonElement>(null);
  const agentTrigger = useRef<HTMLButtonElement>(null);
  const Tab = tabs[state.tab];
  const filters = { day: state.day && formatDayLabel(state.day), agent: missing ? `${state.agent} · not found` : state.agent };
  const filtered = filters.day || filters.agent;
  return (
    <>
      <PageHeader
        title="Home"
        description="What your agents did, who they helped, what it cost and what went wrong."
        className="sm:max-md:flex-col"
        actions={<>
          <RangeMenu state={state} trigger={rangeTrigger} />
          <AgentMenu state={state} trigger={agentTrigger} slugs={menuSlugs} missing={missing} />
          <CopyAsPrompt prompt={prompt} />
          <span className="px-1 text-[13px]/5 whitespace-nowrap"><InlineLink to="sql">Query with SQL</InlineLink></span>
        </>}
      />
      <LinkTabs label="Home" className={cn("mt-1.5 gap-7", filtered && "mb-4")}
        items={(Object.keys(HOME_TABS) as HomeTab[]).map(tab => ({
          to: state.hrefFor(tab), active: state.tab === tab, label: HOME_TABS[tab],
          marker: tab === "issues" && !loading && !error && count !== undefined
            ? <span className="text-placeholder ml-1.5 font-normal tabular-nums">{count}</span> : undefined,
        }))}
        end={
          <div className="text-muted-foreground hidden items-center gap-2 text-[13px]/5 whitespace-nowrap lg:flex">
            <span className="xl:hidden">Ask from your coding tool</span>
            <span className="hidden xl:inline">Ask about this data from Claude Code, Codex or another tool</span>
            <span>·</span>
            <InlineLink disabled={!prompt} onClick={() => prompt && connect?.open({
              prompt, intro: "Add the camelRun MCP server once, then ask about this same data in plain words.",
            })}>Connect</InlineLink>
          </div>
        }
      />
      {filtered && (
        <div className="mb-6 flex flex-wrap gap-2">
          {(["day", "agent"] as const).map(key => filters[key] && (
            <Button key={key} size="sm" variant="outline" className="bg-card dark:bg-card hover:border-strong max-w-full font-normal"
              onClick={event => {
                const next = event.currentTarget.nextElementSibling;
                const trigger = key === "day" ? rangeTrigger : agentTrigger;
                (next instanceof HTMLButtonElement ? next : trigger.current)?.focus();
                state.clear(key);
              }}>
              <span className="truncate">Showing {filters[key]}</span>
              <span className="sr-only">, clear</span>
              <X className="text-muted-foreground group-hover/button:text-foreground size-3" />
            </Button>
          ))}
        </div>
      )}
      <AskContext value={setAsk}>
        <RenamedUntitled agents={agents.data}><Suspense fallback={<PageSpinner />}><Tab state={state} /></Suspense></RenamedUntitled>
      </AskContext>
    </>
  );
}
