import { useMemo, type ReactNode } from "react";
import { List } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAgents } from "@/lib/client/agents";
import { useGoal } from "@/lib/client/goals";
import { useIssueList } from "@/lib/client/issues";
import { useMe } from "@/lib/client/me";
import type { Goal } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { useHomeState } from "@/lib/home-state";
import { formatCount, formatDayRange } from "@/lib/time-words";
import { useGoalDetail, type RunSample } from "@/pages/home/outcomes/data";
import { Bone, GoalWords, LoadError } from "@/pages/home/outcomes/parts";
import { RunList } from "@/pages/home/outcomes/run-list";
import { formatRate, goalHow, periodWords, rateChangeWords, thenWords, wordsText } from "@/pages/home/outcomes/words";
import { CopyAsPrompt } from "../copy-as-prompt";
import { ObsDrawer } from "../drawer";
import { InlineLink } from "../inline-link";
import { Parts } from "../issue-table";
import { openEndedRuns as openRunsDrawer, type RunsFilter } from "./runs-filter";

function Part({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-8 first:mt-0">
      <h3 className="text-[15px]/[22px] font-semibold">{title}</h3>
      {note && <p className="text-muted-foreground mt-0.5 text-[13px]/5">{note}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

function goalPrompt(goal: Goal, team: string | undefined, when: string, agent: string | undefined) {
  const scope = agent ? `only the ${JSON.stringify(agent)} agent` : "all agents";
  return `Use the camelRun MCP server to look at ${team || "my camelRun account"} ${when}, ${scope}. `
    + `Look at the goal “${goal.name || goal.slug}” (how it's counted: ${lower(wordsText(goalHow(goal)))}). `
    + "Find the runs where people tried for it and didn't get there, tell me why, and what would win back the most of them.";
}

/** A goal: how often it was reached, and where it got stuck when its own tool failed. */
export function GoalDrawer({ value }: { value: string }) {
  const state = useHomeState();
  const { window, agent } = state;
  const goal = useGoal(value);
  const me = useMe();
  // As on Home, a prompt names an agent only when the slug is valid and the account has that agent.
  const agents = useAgents();
  const named = agent && /^[A-Za-z0-9_.-]{1,128}$/.test(agent) && agents.data?.some(a => a.slug === agent) ? agent : undefined;
  const now = useMemo(() => Date.now(), []);
  const current = { since: window.since, until: window.until, agent };
  const previous = { since: window.prevSince, until: window.prevUntil, agent };
  const matcher = goal.data?.matcher;
  const tool = matcher?.kind === "tool_step" ? matcher.tool : undefined;
  const detail = useGoalDetail({
    slug: value, current, previous, tool, missesAreTries: matcher?.kind === "run_status", session: goal.data?.session ?? undefined,
  }, !!goal.data);
  // The tool's issues, named as Issues names them, most people first.
  const issueList = useIssueList({ days: window.days, agent });
  const toolIssues = tool ? issueList.data?.issues.filter(i => i.toolName === tool).sort((a, b) => b.people - a.people).slice(0, 3) : undefined;
  const when = periodWords(state);
  const dates = state.day ? "" : ` (${formatDayRange(window.days[0], window.days.at(-1)!)}, ${window.days.at(-1)!.slice(0, 4)})`;
  // A session-scoped goal's runs stay in its session.
  const openRuns = (filters: Omit<RunsFilter, "since" | "until">) =>
    openRunsDrawer({ ...current, session: goal.data?.session ?? undefined, ...filters });

  if (goal.error && !goal.data) {
    const gone = goal.error.status === 404;
    return (
      <ObsDrawer title="Goal">
        {gone ? <p className="text-sm/5">This goal no longer exists.</p> : <LoadError what="this goal" onRetry={goal.reload} />}
      </ObsDrawer>
    );
  }
  if (!goal.data) {
    return <ObsDrawer title="Goal"><Bone className="h-6 w-2/3" /><Bone className="mt-3 h-4 w-1/2" /></ObsDrawer>;
  }
  const g = goal.data;
  const d = detail.data;
  const change = d?.previous.truncated ? "The change can't be measured for this range."
    : d && rateChangeWords(d.current.rate, d.previous.rate, thenWords(state));
  const sample = (title: string, data: RunSample, filters: Omit<RunsFilter, "since" | "until">, note?: ReactNode) => (
    <Part title={title} note={note}>
      <RunList runs={data.runs} now={now} total={data.count} onAll={() => openRuns(filters)} />
    </Part>
  );

  return (
    <ObsDrawer
      title={g.name || g.slug}
      status={<span className="text-muted-foreground text-[13px]/5">
        Goal · <GoalWords words={goalHow(g)} />{g.session && <> · only session <code className="font-mono text-xs">{g.session}</code></>}
      </span>}
      meta={d?.current.truncated ? "This goal's rate can't be measured for this range." : d ? (
        <>
          <span className="text-foreground block text-[15px]/[22px]">
            {d.current.reachedRuns
              ? `${formatCount(d.current.reachedRuns)} ${d.current.reachedRuns === 1 ? "run" : "runs"} reached it ${when}.`
              : `Not reached ${when}.`}
          </span>
          {d.current.eligibleRuns > 0 && (
            <span className="mt-1 block">
              {formatRate(d.current.rate)} of {g.session ? "the" : "all"} {formatCount(d.current.eligibleRuns)} runs{g.session ? " in its session" : ""}
              {change && <> · {change}</>}
            </span>
          )}
          {g.description && <span className="mt-1 block">{g.description}</span>}
        </>
      ) : detail.error ? undefined : <><Bone className="mt-1 h-5 w-3/4" /><Bone className="mt-1.5 h-4 w-1/2" /></>}
      actions={<>
        <CopyAsPrompt variant="default" prompt={agent && !named ? undefined : goalPrompt(g, me.data?.name, when + dates, named)} />
        {!d?.current.truncated && !!d?.current.reachedRuns && (
          <Button variant="outline" onClick={() => openRuns({ goal: g.slug, goalHit: true })}>
            <List /> See the {formatCount(d.current.reachedRuns)} {d.current.reachedRuns === 1 ? "run" : "runs"}
          </Button>
        )}
      </>}
    >
      {detail.error && !d ? <LoadError what="this goal's runs" onRetry={detail.reload} /> : !d ? (
        <div className="flex flex-col gap-3"><Bone className="h-5 w-1/3" /><Bone className="h-40 w-full" /></div>
      ) : d.current.truncated || d.stuck?.truncated || d.misses?.truncated ? (
        <p className="text-muted-foreground text-[13px]/5">The number of runs can't be measured for this range.</p>
      ) : tool ? (
        d.stuck && d.stuck.count > 0 ? sample(`When ${tool} failed`, d.stuck, { goal: g.slug, goalHit: false, tool }, (
          <>
            In {formatCount(d.stuck.count)} {d.stuck.count === 1 ? "run" : "runs"} that didn't reach it,{" "}
            <code className="text-foreground font-mono text-xs">{tool}</code> was called and failed
            {d.stuck.people && !toolIssues?.length ? `, for ${formatCount(d.stuck.people)} ${d.stuck.people === 1 ? "person" : "people"}` : ""}.
            {toolIssues?.map(issue => (
              <span key={issue.key} className="mt-1 block">
                Tracked in Issues: <InlineLink onClick={() => openDrawer("issue", issue.key)}><Parts parts={issue.title} /></InlineLink>
              </span>
            ))}
          </>
        )) : (
          <p className="text-muted-foreground text-[13px]/5">
            <code className="text-foreground font-mono text-xs">{tool}</code> didn't fail in any run that missed this goal {when}.
          </p>
        )
      ) : d.misses ? (
        d.misses.count > 0
          ? sample("Runs that didn't reach it", d.misses, { goal: g.slug, goalHit: false })
          : <p className="text-muted-foreground text-[13px]/5">Every run it counts reached it {when}.</p>
      ) : d.reached.count > 0 ? (
        sample("Recent runs that reached it", d.reached, { goal: g.slug, goalHit: true },
          "Misses aren't recorded for this kind of goal, only the runs that reached it.")
      ) : (
        <p className="text-muted-foreground text-[13px]/5">Misses aren't recorded for this kind of goal.</p>
      )}
    </ObsDrawer>
  );
}
