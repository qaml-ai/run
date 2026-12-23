/**
 * LLM judge planning for an eval run, kept pure so its idempotency is testable (evals/store.ts drives it).
 *
 * A judge is identified by its trial and grader (`judgeKey`), never by a position in a list: the judge items are
 * rebuilt from the stored pending results on every attempt, in a fixed order, so a retry after an eviction or a failed
 * start produces the same items in the same chunks, and verdicts are matched back by key from each item's metadata.
 */
import { retirementOf } from "../model-ids.ts";
import { effectiveGraders, JUDGE_INSTRUCTIONS, judgePrompt } from "./graders.ts";
import { EVAL_JUDGE_CHUNK_ITEMS, type EvalSet, type LlmGrader } from "./types.ts";

export interface PendingJudgeRow {
  variant: string;
  caseId: string;
  trial: number;
  /** Ids of the trial's LLM graders still to run. */
  graderIds: string[];
  /** Bounded final answer and replay evidence, kept only while judges are pending. */
  answer: string;
  work?: string;
}

export type JudgeMetadata = {
  variant: string;
  caseId: string;
  trial: number;
  graderId: string;
};

export interface JudgeItem {
  prompt: string;
  target: { config: { model: string; builtins: never[]; instructions: string } };
  metadata: JudgeMetadata;
}

export function judgeKey(m: JudgeMetadata): string {
  return JSON.stringify([m.variant, m.caseId, m.trial, m.graderId]);
}

/** The judge metadata of a swarm item, or null when it is not one. */
export function judgeMetadataOf(metadata: Record<string, unknown> | null | undefined): JudgeMetadata | null {
  if (!metadata) return null;
  const { variant, caseId, trial, graderId } = metadata;
  if (typeof variant !== "string" || typeof caseId !== "string" || typeof trial !== "number" || typeof graderId !== "string") return null;
  return { variant, caseId, trial, graderId };
}

/** Every pending judge as a swarm item, sorted by (variant, case, trial, grader) whatever order the rows came in. */
export function buildJudgeItems(set: Pick<EvalSet, "defaults" | "cases">, rows: PendingJudgeRow[]): JudgeItem[] {
  const cases = new Map(set.cases.map((c) => [c.id, c]));
  const items: JudgeItem[] = [];
  for (const row of rows) {
    const c = cases.get(row.caseId);
    if (!c) continue;
    const graders = effectiveGraders(set.defaults, c);
    for (const graderId of row.graderIds) {
      const g = graders.find((x) => x.id === graderId);
      if (!g || g.type !== "llm") continue;
      items.push({
        prompt: judgePrompt(g as LlmGrader, c.input.prompt, row.answer, row.work),
        target: { config: { model: retirementOf(g.judge.model)?.replacement ?? g.judge.model, builtins: [], instructions: JUDGE_INSTRUCTIONS } },
        metadata: { variant: row.variant, caseId: row.caseId, trial: row.trial, graderId },
      });
    }
  }
  return items.sort((a, b) => {
    const x = judgeKey(a.metadata);
    const y = judgeKey(b.metadata);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/**
 * The pending judges' keys in the order `buildJudgeItems` gives them, without building prompts or reading answers:
 * what a tick needs to plan and chunk the judges.
 */
export function planJudges(set: Pick<EvalSet, "defaults" | "cases">, rows: Array<Omit<PendingJudgeRow, "answer">>): JudgeMetadata[] {
  const cases = new Map(set.cases.map((c) => [c.id, c]));
  const out: JudgeMetadata[] = [];
  for (const row of rows) {
    const c = cases.get(row.caseId);
    if (!c) continue;
    const graders = effectiveGraders(set.defaults, c);
    for (const graderId of row.graderIds) {
      if (graders.some((g) => g.id === graderId && g.type === "llm")) {
        out.push({ variant: row.variant, caseId: row.caseId, trial: row.trial, graderId });
      }
    }
  }
  return out.sort((a, b) => {
    const x = judgeKey(a);
    const y = judgeKey(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** Splits judge items into swarms of at most `size` items (each swarm's request stays far under the RPC limit). */
export function chunkJudgeItems<T>(items: T[], size = EVAL_JUDGE_CHUNK_ITEMS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
