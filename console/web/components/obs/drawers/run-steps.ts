import type { HistoryMessage, SessionRun, Step } from "@/lib/client/types";

export type StepRow = {
  key: string; kind: "person" | "model" | "tool" | "reply"; name: string; retry: boolean; failed: boolean;
  text?: string; textTone?: "ink" | "muted" | "error";
  offsetMs?: number; durationMs?: number; costUsd?: number; costStatus?: Step["costStatus"];
  input?: string; result?: string; error?: string;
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
  return reply ? [{ key: "reply", kind: "reply", name: "", retry: false, failed: false, text: `“${cut(reply, 280)}”`, textTone: "ink" }] : [];
}

function toolRow(id: string, name: string, input: string | undefined, answer?: HistoryMessage, step?: Step): StepRow {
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
    key: "person", kind: "person", name: actor || "Person", retry: false, failed: false,
    text: title && `“${title}”`, textTone: "ink",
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
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const calls = message.stepCalls ?? [];
      const text = calls.length ? called(calls.map(c => c.name)) : undefined;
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

  const ordered = [...steps].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.id.localeCompare(b.id));
  const children = new Map<string, string[]>();
  let modelCalls = 0, modelCostUsd = 0, toolCostUsd = 0;
  for (const step of ordered) {
    if (step.kind === "model") {
      modelCalls++;
      modelCostUsd += step.costUsd;
    } else {
      toolCostUsd += step.costUsd;
      const names = children.get(step.parentId);
      if (names) names.push(step.toolName);
      else children.set(step.parentId, [step.toolName]);
    }
  }
  for (const step of ordered) {
    const { id, durationMs, costUsd, costStatus } = step;
    const timing = { offsetMs: Date.parse(step.startedAt) - run.startedAt, durationMs, costUsd, costStatus };
    if (step.kind === "tool") {
      rows.push({ ...toolRow(id, step.toolName, inputs.get(id), answers.get(id), step), ...timing });
    } else {
      const names = children.get(id);
      const text = !step.ok ? step.errorSummary : names ? called(names) : undefined;
      rows.push({
        key: id, kind: "model", name: modelName(step.model), retry: !!step.retryOf, failed: !step.ok,
        text, textTone: step.ok ? "muted" : "error", ...timing,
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
