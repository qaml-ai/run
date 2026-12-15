import { createHash } from "node:crypto";
import { runPath } from "../../../shared/run-link.ts";
import type { Agent } from "../agent/context.ts";
import { DEFAULT_EVENT_WINDOW_MS, matchesAgentScope, type GoalDefinition } from "../lib/goal-matcher.ts";
import { isSensitiveMcpTool } from "../lib/sensitive-mcp.ts";
import { redactTranscriptText } from "../ops-transcripts.ts";
import { TOOL_LOOP_ERROR_CODE } from "../pi/tool-loop-guard.ts";
import type { StoredRunOutcome } from "../pi/run-outcome.ts";
import type { RunIndexItem } from "../runs-observability.ts";
import type { ToolCallSummary } from "../types.ts";
import type { EvalCase, GraderSpec } from "./types.ts";

export type Target = { agent?: string; definitionSlug?: string };
export type Coverage = {
  since: number; until: number; scanned: number; analyzed: number; truncated: boolean;
  admissionRefusals?: number; issues: "available" | "unavailable"; issuesTruncated?: boolean;
  freshnessLagMs?: number | null; deliveryDrops?: number;
};
type Source = NonNullable<EvalCase["source"]>;
export type Suggestion = {
  id: string; target: Target; goal?: string; direction: "prevent" | "preserve"; reason: string;
  sampleSize: number; revision: number; state: "draft" | "accepted" | "dismissed";
  evidence: Array<Source & { url: string; responses: number | null; outputTokens: number | null }>;
  coverage: Coverage; edited?: boolean; eventMissOnly?: boolean; case: EvalCase; accepted?: { slug: string; version: number; caseId: string };
};
export type Sample = {
  id: string; prompt: string; answer: string; schema?: Record<string, unknown>; invalid?: boolean; corrected?: boolean;
  tool?: Pick<ToolCallSummary, "name" | "ok">;
  rubric?: string; outcomeId?: string; verdict?: string; revised?: boolean; responses: number | null; outputTokens: number | null;
};

// An opaque value in a credential field can lack any recognizable token prefix.
const sensitive = /["'](?:authorization|cookie|password|secret|token|api_?key)["']\s*:/i;

function safeToolName(name?: string) {
  return name?.trim() && name.length <= 128 && !isSensitiveMcpTool(name) && name === redactTranscriptText(name) ? name : undefined;
}

// A late call also checks that replay consumed the preceding rounds. The run summary
// mixes codemode with its nested calls, but only the outer call can be replayed.
function recordedTool(json: string): Sample["tool"] {
  const calls: ToolCallSummary[] = JSON.parse(json);
  const call = calls.findLast(c => c.name === "codemode") ?? calls.at(-1);
  if (!call || typeof call.ok !== "boolean") return;
  const { name, ok } = call;
  if (safeToolName(name)) return { name, ok };
}

// Only the source agent reads message content. Return short, redacted examples, never history, tool
// arguments, verification commands, reasoning or grader explanations. Leave room in the 64 KiB case.
export function readSamples(t: Agent, tenantId: string, ids: string[]): Sample[] {
  if (t.destroying || t.readConfigOrNull()?.tenantId !== tenantId) return [];
  t.ensureSql();
  const samples: Sample[] = [];
  for (const row of t.ctx.storage.sql.exec<{
    id: string; prompt: string; text: string; output_json: string | null; output_schema_json: string | null;
    output_grade_json: string | null; outcome_json: string | null; responses: number | null; outputTokens: number | null;
    tool_calls_json: string;
  }>(`SELECT id, prompt, text, output_json, output_schema_json, output_grade_json, outcome_json, tool_calls_json,
      CASE WHEN records_responses THEN (SELECT COUNT(*) FROM run_responses WHERE run_id = runs.id) END AS responses,
      (SELECT SUM(json_extract(usage_json, '$.outputTokens')) FROM run_responses WHERE run_id = runs.id) AS outputTokens
    FROM runs WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('completed','failed')
      AND admission_origin <> 'swarm' AND batched_into IS NULL
      AND id NOT IN (SELECT batched_into FROM runs WHERE batched_into IS NOT NULL)`, JSON.stringify(ids))) {
    if (row.prompt.length > 8000 || sensitive.test(row.prompt)) continue;
    const prompt = redactTranscriptText(row.prompt).trim();
    if (!prompt || JSON.stringify(prompt).length > 8000) continue;
    const grade = row.output_grade_json && JSON.parse(row.output_grade_json);
    const outcome: StoredRunOutcome | null = row.outcome_json && JSON.parse(row.outcome_json);
    const schema = row.output_schema_json;
    const answer = (row.output_json ?? row.text).trim();
    samples.push({
      id: row.id, prompt, responses: row.responses, outputTokens: row.outputTokens, tool: recordedTool(row.tool_calls_json),
      answer: answer.length <= 1000 && !sensitive.test(answer) && answer === redactTranscriptText(answer) ? answer : "",
      schema: schema?.startsWith("{") && schema.length <= 6000 && !sensitive.test(schema) && schema === redactTranscriptText(schema) ? JSON.parse(schema) : undefined,
      invalid: grade?.status === "invalid", corrected: grade?.retries > 0,
      rubric: outcome && outcome.rubric.length <= 4000 && !sensitive.test(outcome.rubric) ? redactTranscriptText(outcome.rubric) : undefined,
      outcomeId: outcome?.id, verdict: outcome?.evaluations.at(-1)?.result, revised: (outcome?.evaluations.length ?? 0) > 1,
    });
  }
  return samples;
}

type Signal = Pick<RunIndexItem, "runId" | "agentId" | "agentKey" | "startedAt" | "endedAt" | "goals" |
  "configHash" | "status" | "failedTools" | "toolCallCount" | "toolErrorCount" | "errorCode" | "error">;
export type Issue = { key: string; recovered: boolean; consoleUrl?: string };

// Compare each run to the goals that applied to its agent, even in a definition-wide scan.
function goalSignals(r: Signal, s: Sample, goals: GoalDefinition[], until: number) {
  const eligible = r.status === "completed" && r.goals ? goals.filter(g =>
    g.enabled && g.updatedAt <= r.startedAt && matchesAgentScope(g.agent, r.agentId, r.agentKey)) : [];
  const missed = eligible.filter(({ slug, matcher: m }) => {
    if (r.goals.some(h => h.goal === slug)) return false;
    switch (m.kind) {
      case "run_status": return m.status === "completed";
      case "rubric_outcome": return (!m.outcomeId || m.outcomeId === s.outcomeId) && (m.result ?? "satisfied") === "satisfied";
      case "customer_event": return r.endedAt != null && r.endedAt + (m.windowMs ?? DEFAULT_EVENT_WINDOW_MS) <= until;
      // The report carries at most 64 successful tool names. Conditional matches arrive asynchronously.
      case "tool_call": return r.toolCallCount <= 64 && !m.argConditions?.length && !m.outputConditions?.length;
    }
  });
  return {
    missed: missed.map(g => g.slug).join(", "),
    event: eligible.some(g => g.matcher.kind === "customer_event"),
    onlyEvents: missed.every(g => g.matcher.kind === "customer_event"),
  };
}

function proposal(r: Signal, s: Sample, { missed, event, onlyEvents }: ReturnType<typeof goalSignals>, goal?: string, issue?: Issue) {
  const tool = r.failedTools[0] && redactTranscriptText(r.failedTools[0]).slice(0, 128);
  const loop = r.errorCode === TOOL_LOOP_ERROR_CODE;
  const failedRubric = s.verdict && s.verdict !== "satisfied";
  const reasons = [
    s.invalid ? "Invalid structured output" : s.corrected && "Output needed correction",
    failedRubric ? "Failed outcome rubric" : s.revised && "Rubric needed revision",
    loop && "Tool loop detected",
    (tool || r.toolErrorCount) && `Failed tool${tool ? " " + tool : ""}${r.status === "completed" ? " (run completed)" : ""}`,
    r.status === "failed" && `Run failed (${r.error?.category ?? "unknown"})`,
    missed && "Missed goal " + missed,
  ].filter(Boolean);
  // The warehouse is optional and its example window moves. A later issue annotation must
  // never mint another identity for the same observation (even after dismissal).
  // Events can arrive even after the attribution window via an explicit run ID. Keep one
  // identity per eligible run as it moves from pending to missed or hit.
  const signal = event ? ["event", r.runId] : reasons.length ? [...reasons] : [s.verdict, s.answer];
  if (issue) reasons.push((issue.recovered ? "Recovered issue " : "Issue ") + issue.key);
  const eventMissOnly = !!missed && onlyEvents && reasons.length === 1;
  const prevent = reasons.length > 0;
  const reason = reasons.join(". ") || (r.goals?.length ? "Example hit goal " + r.goals.map(h => h.goal).join(", ") :
    s.verdict === "satisfied" ? "Satisfied outcome rubric" : "Completed run. Verify the answer before accepting.");
  const graders: GraderSpec[] = [];
  if (s.tool) graders.push({ type: "tool_call", name: s.tool.name, status: s.tool.ok ? "ok" : "failed" });
  if (s.schema) graders.push({ type: "output_schema", schema: s.schema });
  if (!graders.length && !prevent && s.answer) {
    try {
      graders.push({ type: "json_match", equals: JSON.parse(s.answer) });
    } catch {
      graders.push({ type: "exact", value: s.answer });
    }
  }
  // A later successful tool may have confirmed the action. Only flag a claim if every call failed.
  const claim = r.toolCallCount > 0 && r.toolErrorCount === r.toolCallCount && s.answer.match(
    /\b(?:I(?:'ve| have)? (?:issued|processed|sent|cancelled|booked|refunded|updated|deleted)|(?:refund|order|payment|booking|request|message) (?:has been |was |is )(?:issued|processed|completed?|sent|cancelled|confirmed|refunded))\b/i);
  if (claim) graders.push({ type: "not_contains", value: claim[0], caseSensitive: false });
  let rubric = [
    goal, s.rubric,
    missed && `Check that the answer helps the user achieve the goal (${missed}) or explains what remains. Do not assume an action occurred just because the answer claims it.`,
  ].filter(Boolean).join("\n");
  if (!rubric && !graders.length) {
    rubric = tool || r.toolErrorCount || loop || issue?.key.startsWith("tool:")
      ? "Report only verified actions. If the tool fails, explain what remains unresolved and offer a concrete next step."
      : "Resolve the user's request accurately and completely. Do not refuse a supported request or invent a result.";
  }
  if (rubric) graders.push({ type: "llm", rubric, judge: { model: "camelrun/default" } });
  return { signal, direction: prevent ? "prevent" as const : "preserve" as const, reason, graders, eventMissOnly };
}

/** A direction and signal within one config and task. Repeated runs count once each.
 * Stable across rescans even if the latest example changes. */
export function mine(target: Target, goal: string | undefined, runs: Signal[], samples: Sample[],
  issues: Map<string, Issue>, coverage: Coverage, origin: string, goals: GoalDefinition[] = []): Suggestion[] {
  const byRun = new Map(samples.map(s => [s.id, s]));
  const groups = new Map<string, Suggestion>();
  // Late hits can improve the example for the same answer without reopening a dismissed draft.
  const priority = (r: Signal) => issues.has(r.runId) ? 2 : r.goals?.length ? 1 : 0;
  for (const r of runs.toSorted((a, b) => priority(b) - priority(a))) {
    const s = byRun.get(r.runId);
    if (!s) continue;
    byRun.delete(r.runId);
    const observed = goalSignals(r, s, goals, coverage.until);
    const { signal, direction, reason, graders, eventMissOnly } = proposal(r, s, observed, goal, issues.get(r.runId));
    const fingerprint = JSON.stringify([target, goal, r.configHash, signal, s.rubric, s.schema, s.prompt]);
    const id = "sug_" + createHash("sha256").update(fingerprint).digest("hex").slice(0, 32);
    const source = { agentId: r.agentId, runId: r.runId, turn: 1 };
    const draft: Suggestion = groups.get(id) ?? {
      id, target, goal, direction, reason, eventMissOnly: eventMissOnly || undefined,
      sampleSize: 0, revision: 1, state: "draft", coverage, evidence: [],
      case: { id, input: { prompt: s.prompt }, graders, source },
    };
    // An issue-only example can share the prompt and answer with a clean run. Don't
    // count that clean run as evidence of failure.
    if (draft.direction !== direction) continue;
    draft.sampleSize++;
    if (draft.evidence.length < 5) {
      // Replay starts at the prompt. Evidence opens at the failure, even on recovered runs.
      const failed = safeToolName(r.failedTools[0]);
      const focus = failed ? `&failedTool=${encodeURIComponent(failed)}`
        : direction === "prevent" && r.toolCallCount && r.endedAt ? `&issueAt=${r.endedAt}` : `&turn=${source.turn}`;
      const path = issues.get(r.runId)?.consoleUrl ?? "/console/" + runPath(r.agentId, r.runId) + focus;
      draft.evidence.push({ ...source, responses: s.responses, outputTokens: s.outputTokens, url: origin + path });
    }
    groups.set(id, draft);
  }
  return [...groups.values()].sort((a, b) => b.sampleSize - a.sampleSize);
}
