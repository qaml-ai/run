import { warehouseTimestamp } from "@/lib/client/warehouse-time";
import type { HistoryMessage, SessionRun, Step } from "@/lib/client/types";

export type StepRow = {
  key: string; kind: "person" | "model" | "tool" | "reply"; name: string; retry: boolean; failed: boolean;
  text?: string; textTone?: "ink" | "muted" | "error";
  offsetMs?: number; durationMs?: number; costUsd?: number; costStatus?: Step["costStatus"];
  input?: string; result?: string; error?: string;
  /** A failed step's raw code, category and whether it can be retried, as recorded. */
  errorDetail?: string;
  /** A model call's tokens, to check its cost against. */
  tokens?: { input: number; cached: number; output: number };
};

export type RunSteps = {
  rows: StepRow[]; timed: boolean; durationMs: number | null;
  modelCalls: number | null; modelCostUsd: number | null; toolCostUsd: number | null;
  runningCostUsd: number | null; totalCostUsd: number;
  title?: string;
};

const collapse = (text?: string) => text?.trim().replace(/\s+/g, " ") || undefined;
const cut = (text: string, max = 140) => text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
const modelName = (model?: string) => model?.replace(/^[^/]+\//, "") ?? "";

function called(names: string[]) {
  const tools = [...new Set(names)].map(name =>
    names.lastIndexOf(name) === names.indexOf(name) + 1 ? `${name} twice` : name);
  return `Called ${tools.join(", ")}`;
}

/** The run's reply closes the list, as the person's message opens it. */
function replyRow(run: SessionRun): StepRow[] {
  const reply = collapse(run.text);
  if (reply) return [{ key: "reply", kind: "reply", name: "", retry: false, failed: false, text: `“${cut(reply, 280)}”`, textTone: "ink" }];
  // Say plainly when the person got no answer, so a failed run doesn't end mid-list.
  if (run.status === "failed" || run.status === "cancelled") {
    return [{ key: "reply", kind: "reply", name: "", retry: false, failed: false,
      text: run.status === "failed" ? "No reply. The run failed before the agent answered." : "No reply. The run was stopped before the agent answered.",
      textTone: "muted" }];
  }
  return [];
}

/** "{}" or "[]" says nothing, so it isn't shown. */
function emptyJson(text?: string) {
  if (!text?.trim()) return true;
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null && Object.keys(value).length === 0;
  } catch {
    return false;
  }
}

function toolRow(id: string, name: string, args: string | undefined, answer?: HistoryMessage, step?: Step): StepRow {
  const input = emptyJson(args) ? undefined : args;
  const failed = step ? !step.ok : !!answer?.isError;
  const result = answer?.text;
  const error = failed ? step?.errorSummary || result : undefined;
  return {
    key: id, kind: "tool", name, retry: !!step?.retryOf, failed, input, result, error,
    text: failed ? error : result && cut(result.split(/\r?\n/, 1)[0]), textTone: failed ? "ink" : "muted",
  };
}

type Input = { run: SessionRun; actor?: string; steps?: Step[]; messages: HistoryMessage[] };

export function buildRunSteps({ run, actor, steps, messages }: Input): RunSteps {
  const title = collapse(messages.find(m => m.role === "user")?.text);
  const rows: StepRow[] = [{
    key: "person", kind: "person", name: actor || "", retry: false, failed: false,
    // A person's words are quoted; a schedule's prompt isn't anyone's.
    text: title && (actor ? `“${title}”` : title), textTone: "ink",
  }];
  const answers = new Map<string, HistoryMessage>();
  const inputs = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.stepId) answers.set(message.stepId, message);
    if (message.role === "assistant") {
      for (const call of message.stepCalls ?? []) {
        if (call.args !== undefined) inputs.set(call.id, call.args);
      }
    }
  }

  const durationMs = run.endedAt === undefined ? null : run.endedAt - run.startedAt;
  const totalCostUsd = run.usage.costUsd;
  if (!steps?.length) {
    const responses = run.responses?.filter(r => r.kind === "response");
    let index = 0;
    const lastAssistant = messages.findLast(m => m.role === "assistant" && (m.stepCalls?.length || m.text?.trim()));
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const calls = message.stepCalls ?? [];
      // As with timed steps, the last call with no tools wrote the reply.
      const text = calls.length ? called(calls.map(c => c.name))
        : message === lastAssistant && collapse(run.text) ? "Wrote the reply" : undefined;
      if (!text && !message.text?.trim()) continue;
      rows.push({
        key: `model-${message.seq}`, kind: "model", name: modelName(responses?.[index++]?.model),
        retry: false, failed: false, text,
      });
      for (const call of calls) rows.push(toolRow(call.id, call.name, call.args, answers.get(call.id)));
    }
    rows.push(...replyRow(run));
    return {
      rows, title, durationMs, timed: false, modelCalls: responses?.length ?? null,
      modelCostUsd: null, toolCostUsd: null, runningCostUsd: null, totalCostUsd,
    };
  }

  const ordered = steps.map(step => ({ ...step, start: warehouseTimestamp(step.startedAt) }))
    .sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) || a.id.localeCompare(b.id));
  const children = new Map<string, string[]>();
  let modelCalls = 0, modelCostUsd = 0, toolCostUsd = 0;
  for (const step of ordered) {
    if (step.kind === "model") {
      modelCalls++;
      modelCostUsd += step.costUsd;
    } else {
      toolCostUsd += step.costUsd;
      if (step.retryOf) continue;
      const names = children.get(step.parentId);
      if (names) names.push(step.toolName);
      else children.set(step.parentId, [step.toolName]);
    }
  }
  const lastModelStep = ordered.filter(step => step.kind === "model").at(-1);
  for (const step of ordered) {
    const { id, durationMs, costUsd, costStatus } = step;
    const timing = { offsetMs: step.start === null ? undefined : step.start - run.startedAt, durationMs, costUsd, costStatus };
    if (step.kind === "tool") {
      const detail = step.ok ? undefined : [step.errorRawCode, step.errorCategory?.replaceAll("_", " "),
        step.errorRetryable ? "can be retried" : step.errorRawCode || step.errorCategory ? "not retryable" : ""].filter(Boolean).join(" · ");
      rows.push({ ...toolRow(id, step.toolName, inputs.get(id), answers.get(id), step), ...timing, errorDetail: detail || undefined });
    } else {
      const names = children.get(id);
      // A call with no tools either wrote the reply or was the last thing before the run failed.
      const last = step === lastModelStep;
      const text = !step.ok ? step.errorSummary : names ? called(names)
        : last && collapse(run.text) ? "Wrote the reply" : last && run.status === "failed" ? "The run failed after this call" : undefined;
      rows.push({
        key: id, kind: "model", name: modelName(step.model), retry: !!step.retryOf, failed: !step.ok,
        text, textTone: step.ok ? "muted" : "error", ...timing,
        tokens: { input: step.inputTokens, cached: step.cacheReadTokens, output: step.outputTokens },
      });
    }
  }

  rows.push(...replyRow(run));
  const running = run.totals?.reconciles
    ? run.totals.activeTimeUsd + run.totals.vmUsd
    : totalCostUsd - modelCostUsd - toolCostUsd;
  const rounded = Math.round(running * 1_000_000) / 1_000_000;
  return {
    rows, title, durationMs, timed: true, modelCalls, modelCostUsd, toolCostUsd, totalCostUsd,
    runningCostUsd: rounded < 0 ? null : Math.max(0, rounded),
  };
}
