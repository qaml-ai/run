import { useState, type ReactNode } from "react";
import { openEndedRuns as openRuns } from "@/components/obs/drawers/runs-filter";
import { InlineLink } from "@/components/obs/inline-link";
import { Table, TableBody, TableFrame, TableHead, TableHeader, TableMeta, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { agentPath } from "@/lib/config-changes";
import { useAgentIndex } from "@/lib/agent-index";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { navigate } from "@/lib/router";
import { formatCount, formatRunCost, formatSpend } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import type { Breakdown, BreakdownBy, BreakdownRow } from "../usage/model";
import { Cell, Change, LinkRow, RowButton, RowLink, TableFooter, TotalRow } from "../usage/obs-table";
import { periodWords, plural, shareWords } from "../usage/words";

const columnName: Record<BreakdownBy, string> = { model: "Model", agent: "Agent", person: "Person", tool: "Tool", session: "Session" };
// Ink down to light grey: the five biggest rows, then Other. Red stays for failures only.
const SHADES = [100, 76, 58, 44, 32];
const shade = (i: number | undefined) => `color-mix(in oklab, var(--foreground) ${i === undefined ? 18 : SHADES[i]}%, var(--card))`;

type Line = { name: ReactNode; meta?: ReactNode; plain: string; open?: () => void; to?: string; mono?: boolean };

type Sessions = Map<string, { key: string; definition: string | null }>;

function line(row: BreakdownRow, state: HomeState, setBy: (by: BreakdownBy) => void, sessions: Sessions, more?: () => void): Line {
  const { window, agent } = state;
  const agents = row.agents && (row.agents.count > 1
    ? `${row.agents.first} and ${plural(row.agents.count - 1, "other agent", "other agents")}` : row.agents.first);
  switch (row.kind) {
    case "session": {
      const found = sessions.get(row.key);
      const name = found?.key ?? row.name;
      return {
        name, plain: name, mono: /^agt_/.test(name), to: `sessions/${encodeURIComponent(row.key)}`,
        meta: [found?.definition, row.runs ? `${plural(row.runs, "run", "runs")} · ${formatRunCost(row.spend / row.runs)} a run` : undefined]
          .filter(Boolean).join(" · ") || undefined,
      };
    }
    case "otherSessions":
      return {
        name: "Other sessions", plain: "Other sessions", open: more,
        meta: [row.sessions !== undefined && plural(row.sessions, "session", "sessions"), row.runs !== undefined && plural(row.runs, "run", "runs")].filter(Boolean).join(" · "),
      };
    case "model":
      return {
        name: row.name, plain: row.name, mono: true,
        meta: row.estimatedCalls ? `≈ ${plural(row.estimatedCalls, "call", "calls")} priced from token counts` : undefined,
        open: () => openRuns({ since: window.since, until: window.until, agent, model: row.key }),
      };
    case "notModelCalls":
      return { name: "Tools and running time", plain: "Tools and running time", meta: "Tool fees and time agents spent working", open: () => setBy("tool") };
    case "modelCalls":
      return { name: "Model calls", plain: "Model calls", meta: "What the models charged for every call", open: () => setBy("model") };
    case "runningTime":
      return { name: "Running time", plain: "Running time", meta: "Agents at work, billed by the second, and charges not tied to one call" };
    case "tool":
      return {
        name: row.name, plain: row.name, mono: true, meta: row.calls !== undefined ? plural(row.calls, "call", "calls") : undefined,
        open: () => openRuns({ since: window.since, until: window.until, agent, calledTool: row.name }),
      };
    case "agent":
      return {
        name: row.name, plain: row.name, to: agentPath(row.name),
        meta: row.runs ? `${plural(row.runs, "run", "runs")} · ${formatRunCost(row.spend / row.runs)} a run` : undefined,
      };
    case "untitledAgents":
      return {
        name: "Untitled agents", plain: "Untitled agents",
        meta: ["One for each session started without an agent", row.runs && plural(row.runs, "run", "runs")].filter(Boolean).join(" · "),
      };
    case "noAgent":
      return { name: "No agent", plain: "No agent", meta: ["Sessions not made from an agent", row.runs && plural(row.runs, "run", "runs")].filter(Boolean).join(" · ") };
    case "person":
      return {
        name: row.name, plain: row.name, meta: row.runs !== undefined ? plural(row.runs, "run", "runs") : undefined,
        open: () => openDrawer("person", row.name),
      };
    case "everyoneElse":
      return {
        name: "Everyone else", plain: "Everyone else", open: more,
        meta: [row.people !== undefined && plural(row.people, "person", "people"), row.runs !== undefined && plural(row.runs, "run", "runs")].filter(Boolean).join(" · "),
      };
    case "noPerson":
      return {
        name: "Not tied to a person", plain: "Not tied to a person",
        meta: [agents, row.runs !== undefined && plural(row.runs, "run", "runs")].filter(Boolean).join(" · "),
      };
  }
}

/** One bar above the table, split into the same rows: the five biggest, then Other. Hover links a segment and its row. */
function ShareBar({ segments, total, lit, onLight }: {
  segments: { keys: string[]; label: string; spend: number; shade?: number }[]; total: number;
  lit?: string; onLight: (key?: string) => void;
}) {
  return (
    <div role="img" aria-label="Share of spend" className="mb-3 flex h-3 w-full gap-px" onMouseLeave={() => onLight(undefined)}>
      {segments.map(segment => {
        const on = !lit || segment.keys.includes(lit);
        return (
          <Tooltip key={segment.keys.join("|")}>
            <TooltipTrigger render={
              <div className="h-full min-w-0.5 motion-safe:transition-opacity motion-safe:duration-[120ms]"
                style={{ flexGrow: segment.spend, flexBasis: 0, background: shade(segment.shade), opacity: on ? 1 : 0.35 }}
                onMouseEnter={() => onLight(segment.keys[0])} />
            } />
            <TooltipContent>{segment.label} · {shareWords(segment.spend, total)} · {formatSpend(segment.spend)}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

export function WhereItWent({ state, data, setBy, shown, onMore, onFewer, comparable }: {
  state: HomeState; data: Breakdown; setBy: (by: BreakdownBy) => void;
  shown: number; onMore?: () => void; onFewer?: () => void; comparable: boolean;
}) {
  const [lit, setLit] = useState<string>();
  const words = periodWords(state);
  const { total, by } = data;
  // A session's name and agent come from the sessions list the console already holds, so no extra request.
  const index = useAgentIndex({ enabled: by === "session" });
  const sessions: Sessions = new Map(index.agents?.map(a => [a.id, { key: a.key, definition: a.definition }]));
  // When every session with spend is listed, there is no remainder to show.
  const rows = data.rows.filter(row => row.kind !== "otherSessions" || row.spend || row.previous || row.sessions);
  const positive = rows.filter(row => row.spend > 0).sort((a, b) => b.spend - a.spend);
  const top = positive.slice(0, positive.length > 6 ? 5 : 6);
  const rest = positive.filter(row => !top.includes(row));
  // Groups of many (everyone else, no person) wear the light Other shade, so ink goes to the named rows.
  const group = (row: BreakdownRow) => row.kind === "everyoneElse" || row.kind === "noPerson" || row.kind === "otherSessions";
  const shades = new Map(top.filter(row => !group(row)).map((row, i) => [row.key, i < 5 ? i : undefined]));
  const lines = new Map(rows.map(row => [row.key, line(row, state, setBy, sessions, onMore)]));
  // Segments follow the table's order, so the bar reads like the rows under it. Shades follow size.
  const segments: { keys: string[]; label: string; spend: number; shade?: number }[] = [
    ...rows.filter(row => top.includes(row)).map(row => ({ keys: [row.key], label: lines.get(row.key)!.plain, spend: row.spend, shade: shades.get(row.key) })),
    ...(rest.length ? [{ keys: rest.map(row => row.key), label: "Other", spend: rest.reduce((sum, row) => sum + row.spend, 0) }] : []),
  ];
  const people = Math.min(shown, rows.filter(row => row.kind === "person").length);
  const listed = Math.min(shown, rows.filter(row => row.kind === "session").length);
  const segmentOf = (key: string) => segments.find(segment => segment.keys.includes(key));
  return (
    <>
      {by === "person" && data.typical && (
        <p className="text-muted-foreground mb-3 text-[13px]/5">
          Half of people cost under {formatSpend(data.typical.medianUnder)} · top 5% over {formatSpend(data.typical.topFivePercentOver)}
        </p>
      )}
      {total.spend > 0 && <ShareBar segments={segments} total={total.spend} lit={lit} onLight={setLit} />}
      <TableFrame>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>{columnName[by]}</TableHead>
              <TableHead numeric className="w-[14%]">Share</TableHead>
              {comparable && <TableHead numeric className="w-[18%]">{words.column}</TableHead>}
              <TableHead numeric className="w-[16%]">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(row => {
              const { name, meta, open, to, mono } = lines.get(row.key)!;
              const segment = segmentOf(row.key);
              const swatch = segment ? shade(segment.shade) : "transparent";
              const label = to ? <RowLink to={to} className={cn(mono && "font-mono text-xs/5")}>{name}</RowLink>
                : open ? <RowButton onClick={open} className={cn(mono && "font-mono text-xs/5")}>{name}</RowButton>
                : <span className={cn("block truncate text-sm/5 font-medium", mono && "font-mono text-xs/5")}>{name}</span>;
              return (
                <LinkRow key={row.key} lines={meta ? 2 : 1} onOpen={to ? () => navigate(to) : open}
                  onMouseEnter={() => setLit(row.key)} onMouseLeave={() => setLit(undefined)}
                  className={cn(lit && segmentOf(lit) === segment && segment && "bg-muted/50")}>
                  <Cell className="max-w-0">
                    <span className="flex min-w-0 items-start gap-2.5">
                      <span aria-hidden="true" className="mt-1.5 size-2 shrink-0" style={{ background: swatch, outline: segment ? undefined : "1px solid var(--border)" }} />
                      <span className="min-w-0">
                        {label}
                        {meta && <TableMeta>{meta}</TableMeta>}
                      </span>
                    </span>
                  </Cell>
                  <Cell numeric>{shareWords(row.spend, total.spend)}</Cell>
                  {comparable && <Cell numeric><Change current={row.spend} previous={row.previous} comparable={comparable} /></Cell>}
                  <Cell numeric>{row.estimatedCalls ? "≈ " : ""}{formatSpend(row.spend)}</Cell>
                </LinkRow>
              );
            })}
            <TotalRow>
              <Cell>Total</Cell>
              <Cell numeric>100%</Cell>
              {comparable && <Cell numeric><Change current={total.spend} previous={total.previous} comparable={comparable} /></Cell>}
              <Cell numeric>{formatSpend(total.spend)}</Cell>
            </TotalRow>
          </TableBody>
        </Table>
        {(by === "person" || by === "session") && (
          <TableFooter links={(onMore || onFewer) && (
            <>
              {onFewer && <InlineLink onClick={onFewer}>Show fewer</InlineLink>}
              {onMore && <InlineLink onClick={onMore}>Show 25 more</InlineLink>}
            </>
          )}>
            {by === "person"
              ? <>{plural(people + (rows.find(row => row.kind === "everyoneElse")?.people ?? 0), "person", "people")} · top {formatCount(people)} by spend</>
              : <>{plural(listed + (rows.find(row => row.kind === "otherSessions")?.sessions ?? 0), "session", "sessions")} · top {formatCount(listed)} by spend</>}
          </TableFooter>
        )}
        {by === "tool" && (
          <TableFooter>
            A tool shows here when it charges by itself, like web search. Time spent in tools is billed as running time.
          </TableFooter>
        )}
      </TableFrame>
    </>
  );
}
