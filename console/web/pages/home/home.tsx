import { createContext, Suspense, useContext, useLayoutEffect, useState } from "react";
import { CalendarDays, ChevronDown, X } from "lucide-react";
import { useMcpConnect } from "@/components/mcp-connect";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { InlineLink } from "@/components/obs/inline-link";
import { LinkTabs, PageHeader } from "@/components/page-header";
import { PageSpinner } from "@/components/page-spinner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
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
const AskContext = createContext<((text?: string) => void) | undefined>(undefined);

export function useHomePromptAsk(text: string | undefined) {
  const setAsk = useContext(AskContext);
  useLayoutEffect(() => {
    setAsk?.(text);
    return () => setAsk?.(undefined);
  }, [setAsk, text]);
}

function homePrompt({ tab, agent, day, window }: HomeState, ask = asks[tab]) {
  const period = `${window.label.toLowerCase()}, ${window.dates}`;
  const scope = (agent ?? "all agents") + (day ? ", only " + formatDayRange(day, day) : "");
  return `Use the camelRun MCP server to look at my camelRun account, ${period}, ${scope}. ${ask}`;
}

function RangeMenu({ state }: { state: HomeState }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
        <CalendarDays />{state.window.label}<ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[212px]">
        <DropdownMenuRadioGroup value={state.range} onValueChange={value => state.setRange(value as Range)}>
          {ranges.map(range => {
            const { label, dates } = rangeWindow(range, Date.now());
            return (
              <DropdownMenuRadioItem
                key={range}
                value={range}
                className="py-2 pr-2.5 pl-9 data-checked:bg-transparent data-highlighted:bg-accent [&>span:last-child]:right-auto [&>span:last-child]:left-3"
              >
                <span className="flex flex-col">
                  <span className="font-medium">{label}</span>
                  <span className="text-muted-foreground">{dates}</span>
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AgentMenu({ state }: { state: HomeState }) {
  const { data, error, loading } = useAgents();
  const slugs = !loading && !error && data ? data.map(a => a.slug).sort((a, b) => a.localeCompare(b, "en-US")) : [];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
        <span className="max-w-40 truncate">{state.agent ?? "All agents"}</span><ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[min(17rem,var(--available-height))] max-w-[calc(100vw-2rem)] overflow-y-auto">
        <DropdownMenuRadioGroup value={state.agent ?? ""} onValueChange={value => state.setAgent((value as string) || undefined)}>
          <DropdownMenuRadioItem value="">All agents</DropdownMenuRadioItem>
          {slugs.length > 0 && <DropdownMenuSeparator />}
          {slugs.map(slug => <DropdownMenuRadioItem key={slug} value={slug}><span className="truncate">{slug}</span></DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function HomePage() {
  const state = useHomeState();
  const [ask, setAsk] = useState<string>();
  const { data: count, error, loading } = useIssueCount(state.window, state.agent);
  const connect = useMcpConnect();
  const Tab = tabs[state.tab];
  const filters = { day: state.day && formatDayLabel(state.day), agent: state.agent };
  const filtered = filters.day || filters.agent;
  return (
    <>
      <PageHeader
        title="Home"
        description="What your agents did, who they helped, what it cost and what went wrong."
        className="sm:max-md:flex-col"
        actions={<><RangeMenu state={state} /><AgentMenu state={state} /><CopyAsPrompt prompt={homePrompt(state, ask)} /></>}
      />
      <LinkTabs label="Home" className={filtered ? "mb-4" : undefined}
        items={(Object.keys(HOME_TABS) as HomeTab[]).map(tab => ({
          to: state.hrefFor(tab), active: state.tab === tab, label: HOME_TABS[tab],
          marker: tab === "issues" && !loading && !error && count !== undefined
            ? <span className="text-placeholder ml-1.5 font-normal tabular-nums">{count}</span> : undefined,
        }))}
        end={
          <div className="text-muted-foreground hidden items-center gap-2 text-[13px]/5 whitespace-nowrap xl:flex">
            Ask about this data from Claude Code, Cursor or Claude<span>·</span>
            <InlineLink onClick={() => connect?.open()}>Connect</InlineLink>
          </div>
        }
      />
      {filtered && (
        <div className="mb-6 flex flex-wrap gap-2">
          {(["day", "agent"] as const).map(key => filters[key] && (
            <Button key={key} size="sm" variant="outline" className="max-w-full" aria-label={`Clear ${filters[key]}`} onClick={() => state.clear(key)}>
              <span className="truncate">Showing {filters[key]}</span><X className="size-3.5" />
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
