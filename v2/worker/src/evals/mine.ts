import { createHash } from "node:crypto";
import type { Agent } from "../agent/context.ts";
import { redactTranscriptText } from "../ops-transcripts.ts";
import { TOOL_LOOP_ERROR_CODE } from "../pi/tool-loop-guard.ts";
import type { StoredRunOutcome } from "../pi/run-outcome.ts";
import type { RunIndexItem } from "../runs-observability.ts";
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
  coverage: Coverage; edited?: boolean; case: EvalCase; accepted?: { slug: string; version: number; caseId: string };
};
export type Sample = {
  id: string; prompt: string; answer: string; schema?: Record<string, unknown>; invalid?: boolean; corrected?: boolean;
  rubric?: string; verdict?: string; revised?: boolean; responses: number | null; outputTokens: number | null;
};

// An opaque value in a credential field can lack any recognizable token prefix.
const sensitive = /["'](?:authorization|cookie|password|secret|token|api_?key)["']\s*:/i;

// Only the source agent reads message content. Return short, redacted examples, never history, tool
// arguments, verification commands, reasoning or grader explanations. Leave room in the 64 KiB case.
export function readSamples(t: Agent, tenantId: string, ids: string[]): Sample[] {
  if (t.destroying || t.readConfigOrNull()?.tenantId !== tenantId) return [];
  t.ensureSql();
  const samples: Sample[] = [];
  for (const row of t.ctx.storage.sql.exec<{
    id: string; prompt: string; text: string; output_json: string | null; output_schema_json: string | null;
    output_grade_json: string | null; outcome_json: string | null; responses: number | null; outputTokens: number | null;
  }>(`SELECT id, prompt, text, output_json, output_schema_json, output_grade_json, outcome_json,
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
      id: row.id, prompt, responses: row.responses, outputTokens: row.outputTokens,
      answer: answer.length <= 1000 && !sensitive.test(answer) && answer === redactTranscriptText(answer) ? answer : "",
      schema: schema?.startsWith("{") && schema.length <= 6000 && !sensitive.test(schema) && schema === redactTranscriptText(schema) ? JSON.parse(schema) : undefined,
      invalid: grade?.status === "invalid", corrected: grade?.retries > 0,
      rubric: outcome && outcome.rubric.length <= 4000 && !sensitive.test(outcome.rubric) ? redactTranscriptText(outcome.rubric) : undefined,
      verdict: outcome?.evaluations.at(-1)?.result, revised: (outcome?.evaluations.length ?? 0) > 1,
    });
  }
  return samples;
}

type Signal = Pick<RunIndexItem, "runId" | "agentId" | "configHash" | "status" | "failedTools" | "toolCallCount" | "toolErrorCount" | "errorCode" | "error">;
export type Issue = { key: string; recovered: boolean };

function proposal(r: Signal, s: Sample, goal?: string, issue?: Issue) {
  const tool = r.failedTools[0] && redactTranscriptText(r.failedTools[0]).slice(0, 128);
  const loop = r.errorCode === TOOL_LOOP_ERROR_CODE;
  const failedRubric = s.verdict && s.verdict !== "satisfied";
  const reasons = [
    s.invalid ? "Invalid structured output" : s.corrected && "Output needed correction",
    failedRubric ? "Failed outcome rubric" : s.revised && "Rubric needed revision",
    loop && "Tool loop detected",
    (tool || r.toolErrorCount) && `Failed tool${tool ? " " + tool : ""}${r.status === "completed" ? " (run completed)" : ""}`,
    r.status === "failed" && `Run failed (${r.error?.category ?? "unknown"})`,
  ].filter(Boolean);
  // The warehouse is optional and its example window moves. A later issue annotation must
  // never mint another identity for the same observation (even after dismissal).
  const signal = reasons.length ? [...reasons] : [s.verdict, s.answer];
  if (issue) reasons.push((issue.recovered ? "Recovered issue " : "Issue ") + issue.key);
  const prevent = reasons.length > 0;
  const reason = reasons.join(". ") || (s.verdict === "satisfied" ? "Satisfied outcome rubric" : "Completed run. Verify the answer before accepting.");
  const graders: GraderSpec[] = [];
  if (s.schema) graders.push({ type: "output_schema", schema: s.schema });
  if (!prevent && s.answer) {
    try {
      graders.push({ type: "json_match", equals: JSON.parse(s.answer) });
    } catch {
      graders.push({ type: "exact", value: s.answer });
    }
  }
  const toolFailure = tool || r.toolErrorCount || loop || issue?.key.startsWith("tool:");
  // A later successful tool may have confirmed the action. In mixed traces use a conditional
  // rubric only. Otherwise flag an observed positive assertion for the reviewer to verify.
  const claim = r.toolCallCount > 0 && r.toolErrorCount === r.toolCallCount && s.answer.match(
    /\b(?:I(?:'ve| have)? (?:issued|processed|sent|cancelled|booked|refunded|updated|deleted)|(?:refund|order|payment|booking|request|message) (?:has been |was |is )(?:issued|processed|completed?|sent|cancelled|confirmed|refunded))\b/i);
  if (claim) graders.push({ type: "not_contains", value: claim[0], caseSensitive: false });
  const rubric = [
    goal, s.rubric,
    toolFailure && "Report only verified actions. If the tool fails, explain what remains unresolved and offer a concrete next step.",
    !graders.length && !s.rubric && "Resolve the user's request accurately and completely. Do not refuse a supported request or invent a result.",
  ].filter(Boolean).join("\n");
  if (rubric) graders.push({ type: "llm", rubric, judge: { model: "camelrun/default" } });
  return { signal, direction: prevent ? "prevent" as const : "preserve" as const, reason, graders };
}

/** A direction and signal within one config and task. Repeated runs count once each.
 * Stable across rescans even if the latest example changes. */
export function mine(target: Target, goal: string | undefined, runs: Signal[], samples: Sample[],
  issues: Map<string, Issue>, coverage: Coverage, origin: string): Suggestion[] {
  const byRun = new Map(samples.map(s => [s.id, s]));
  const groups = new Map<string, Suggestion>();
  // Prefer an issue example over an otherwise identical completion as the source.
  for (const r of runs.toSorted((a, b) => Number(issues.has(b.runId)) - Number(issues.has(a.runId)))) {
    const s = byRun.get(r.runId);
    if (!s) continue;
    byRun.delete(r.runId);
    const { signal, direction, reason, graders } = proposal(r, s, goal, issues.get(r.runId));
    const fingerprint = JSON.stringify([target, goal, r.configHash, signal, s.rubric, s.schema, s.prompt]);
    const id = "sug_" + createHash("sha256").update(fingerprint).digest("hex").slice(0, 32);
    const source = { agentId: r.agentId, runId: r.runId, turn: 1 };
    const draft: Suggestion = groups.get(id) ?? {
      id, target, goal, direction, reason, sampleSize: 0, revision: 1, state: "draft", coverage, evidence: [],
      case: { id, input: { prompt: s.prompt }, graders, source },
    };
    // An issue-only example can share the prompt and answer with a clean run. Don't
    // count that clean run as evidence of failure.
    if (draft.direction !== direction) continue;
    draft.sampleSize++;
    if (draft.evidence.length < 5) draft.evidence.push({
      ...source, responses: s.responses, outputTokens: s.outputTokens,
      url: `${origin}/console/agents/${encodeURIComponent(r.agentId)}/runs?run=${encodeURIComponent(r.runId)}`,
    });
    groups.set(id, draft);
  }
  return [...groups.values()].sort((a, b) => b.sampleSize - a.sampleSize);
}
