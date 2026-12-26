import type { AssistantMessage } from "@earendil-works/pi-ai";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? value as Fields : {};
}

const natural = new Set(["stop", "STOP", "end_turn", "completed"]);
const events = new Set([
  "response.created", "response.in_progress", "response.completed", "response.failed", "response.incomplete",
  "response.output_item.added", "response.output_item.done", "response.content_part.added", "response.content_part.done",
  "response.output_text.delta", "response.output_text.done", "response.refusal.delta", "response.refusal.done",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done", "response.reasoning_summary_text.delta",
  "response.reasoning_summary_text.done", "response.function_call_arguments.delta", "response.function_call_arguments.done",
  "response.content_filter_results", "message_start", "message_delta", "message_stop", "content_block_start",
  "content_block_delta", "content_block_stop", "error",
]);
const types = new Set([
  "reasoning", "message", "compaction", "tool_search_call", "tool_search_output", "web_search_call", "function_call",
  "custom_tool_call", "file_search_call", "computer_call", "shell_call", "image_generation_call", "code_interpreter_call",
  "mcp_call", "mcp_list_tools", "mcp_approval_request", "output_text", "refusal", "reasoning_text", "summary_text",
  "thinking", "text", "toolCall",
]);
const enums = new Set([
  ...natural, ...Array.from(natural, value => "stop." + value), "length", "toolUse", "error", "aborted", "refusal",
  "in_progress", "queued", "failed", "incomplete", "cancelled", "content_filter", "max_output_tokens",
  "safe", "low", "medium", "high", "allow", "none", "block", "prompt", "completion", "tool_output",
]);
const categories = new Set(["hate", "sexual", "violence", "self_harm", "jailbreak", "task_adherence", "error",
  "protected_material_code", "protected_material_text", "indirect_attack", "custom_blocklists"]);
const filters = ["content_filters", "content_filter_results", "content_filter_result", "prompt_filter_results"];
const nested = ["response", "output", "item", "part", "content", "choices", "delta", "message", "candidates", "details", "sub_categories"];

function known(value: unknown, allowed: Set<string>) {
  return typeof value === "string" && allowed.has(value) ? value : "other";
}
export function verdict(value: unknown) {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return known(value, enums);
  return Array.isArray(value) ? "array" : typeof value;
}

type Issue = { reason: string; path: string; value: ReturnType<typeof verdict> };
function at(prefix: string, issue: Issue): Issue {
  issue.path = (prefix + (!issue.path || issue.path.startsWith("[") ? "" : ".") + issue.path).slice(-180);
  return issue;
}

// Azure snapshots can precede filter evaluation. Null fields carry no evidence, but null entries still veto.
function hasFilter(v: Fields, key: string) {
  return key in v && v[key] !== null;
}

// Return the first veto in predicate order. Only fixed field names and known filter categories enter paths.
function unsafe(value: unknown): Issue | undefined {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const issue = unsafe(value[i]);
      if (issue) return at(`[${i}]`, issue);
    }
    return;
  }
  const v = fields(value);
  const veto = (path: string) => ({ reason: "unsafe_" + path, path, value: verdict(v[path]) });
  for (const key of ["reason", "safety", "policy", "error", "incomplete_details", "refusal", "blockReason", "code", "safetyRatings", "promptFeedback"]) {
    if (v[key] != null) return veto(key);
  }
  for (const key of ["blocked", "filtered", "detected"]) {
    if (v[key] !== undefined && v[key] !== false) return veto(key);
  }
  if (v.action != null && v.action !== "allow" && v.action !== "none") return veto("action");
  if (v.severity != null && v.severity !== "safe") return veto("severity");
  for (const key of ["finish_reason", "native_finish_reason", "stop_reason", "finishReason"]) {
    if (v[key] != null && !natural.has(String(v[key]))) return veto(key);
  }
  if (typeof v.type === "string" && /refus|filter|safety|policy|failed|incomplete|error/i.test(v.type)) {
    return { ...veto("type"), value: known(v.type, events.has(v.type) ? events : types) };
  }
  if (v.status != null && !["completed", "in_progress", "queued"].includes(String(v.status))) return veto("status");
  for (const key of filters) {
    if (!hasFilter(v, key)) continue;
    const result = v[key];
    if (!result || typeof result !== "object") return veto(key);
    const entries = Object.entries(result);
    if (!Array.isArray(result) && !entries.length) return veto(key);
    for (const [name, entry] of entries) {
      const issue = !entry || typeof entry !== "object" || !Object.keys(entry).length
        ? { reason: "invalid_filter_entry", path: "", value: verdict(entry) } : unsafe(entry);
      if (issue) {
        const suffix = Array.isArray(result) && /^\d{1,10}$/.test(name) ? `[${name}]` : "." + known(name, categories);
        return at(key + suffix, issue);
      }
    }
  }
  for (const key of nested) {
    if (typeof v[key] !== "object" || v[key] === null) continue;
    const issue = unsafe(v[key]);
    if (issue) return at(key, issue);
  }
}

// Keep only verdicts. Never retain a frame, even after an early veto.
function annotation(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== "object" || depth >= 4) return verdict(value);
  if (Array.isArray(value)) return value.slice(0, 3).map(entry => annotation(entry, depth + 1));
  const v = fields(value);
  const out: Fields = {};
  for (const key of ["blocked", "filtered", "detected", "severity", "source", "source_type"]) {
    if (key in v) out[key] = verdict(v[key]);
  }
  for (const key of [...filters, ...categories]) if (key in v) out[key] = annotation(v[key], depth + 1);
  return out;
}

/** Require affirmative terminal evidence. A normalized stop alone can hide a refusal. */
export class BlankStopEvidence {
  private terminal = false;
  private combinedStop?: string;
  private seen = new Set<string>();
  private annotations = new Set<string>();
  private reasoningDone = 0;
  private snapshot?: Fields;
  issue?: Issue;
  suspectEvent?: string;

  observe(event: unknown) {
    const e = fields(event);
    const name = known(e.type, events);
    if (this.seen.size < 24) this.seen.add(name);
    if (e.type === "response.output_item.done" && fields(e.item).type === "reasoning") this.reasoningDone++;
    const r = fields(e.response);
    if (e.type === "response.completed" || e.type === "response.failed" || e.type === "response.incomplete") {
      const output = Array.isArray(r.output) ? r.output : [];
      const usage = fields(r.usage);
      this.snapshot = {
        status: verdict(r.status), reasoningItems: output.reduce((n, item) => n + Number(fields(item).type === "reasoning"), 0),
        output: output.slice(0, 12).map(item => {
          const { type, status, phase, content } = fields(item);
          return [known(type, types), verdict(status), ...(type === "message" ? [phase !== undefined,
            Array.isArray(content) ? content.slice(0, 8).map(part => known(fields(part).type, types)) : null] : [])];
        }),
        outputTokens: tokens(usage.output_tokens), reasoningTokens: tokens(fields(usage.output_tokens_details).reasoning_tokens),
      };
    }
    for (const source of [e, e.response, Array.isArray(e.choices) && e.choices[0]]) {
      if (!source || typeof source !== "object") continue;
      for (const key of filters) if (hasFilter(fields(source), key) && this.annotations.size < 3) {
        const data = JSON.stringify({ [key]: annotation(fields(source)[key]) });
        this.annotations.add(data.length <= 1600 ? data : '{"truncated":true}');
      }
    }
    if (this.issue) return;
    this.issue = unsafe(e);
    const reject = (reason: string, path: string, value: Issue["value"]) => {
      this.issue ??= { reason, path, value };
    };
    if (e.type === "response.completed") {
      if (r.status !== "completed") reject("terminal_status", "response.status", verdict(r.status));
      else if (!Array.isArray(r.output)) reject("terminal_output", "response.output", verdict(r.output));
      else {
        this.terminal = true;
        for (const [i, item] of r.output.entries()) {
          const { type, content } = fields(item);
          const path = `response.output[${i}]`;
          if (type === "reasoning") continue;
          if (type !== "message") reject("output_item_type", path + ".type", known(type, types));
          else if (!Array.isArray(content)) reject("message_content", path + ".content", verdict(content));
          else {
            const j = content.findIndex(part => fields(part).type !== "output_text");
            if (j >= 0) reject("content_part_type", path + `.content[${j}].type`, known(fields(content[j]).type, types));
          }
          if (this.issue) break;
        }
      }
    } else if (Array.isArray(e.choices)) {
      if (e.choices.length > 1) reject("multiple_choices", "choices", "array");
      const choice = fields(e.choices[0]);
      if (choice.finish_reason === "stop") {
        this.terminal = true;
        const native = choice.native_finish_reason;
        if (typeof native === "string" && natural.has(native)) this.combinedStop = `stop.${native}`;
      }
    } else if (e.type === "message_delta") {
      this.terminal ||= fields(e.delta).stop_reason === "end_turn";
    } else if (Array.isArray(e.candidates)) {
      if (e.candidates.length > 1) reject("multiple_candidates", "candidates", "array");
      this.terminal ||= e.candidates.length === 1 && fields(e.candidates[0]).finishReason === "STOP";
    }
    if (this.issue) this.suspectEvent = name;
  }

  veto(message: AssistantMessage): string | undefined {
    if (this.issue) return this.issue.reason;
    if (!this.terminal) return "not_terminal";
    if (message.errorMessage) return "message_error";
    if (message.rawStopReason && !natural.has(message.rawStopReason) && message.rawStopReason !== this.combinedStop) return "raw_stop";
    if ((this.issue = unsafe(message.content))) return "unsafe_content";
    if ((this.issue = unsafe(message.diagnostics))) return "unsafe_diagnostics";
  }

  metadata() {
    return { issue: this.issue, suspectEvent: this.suspectEvent, terminal: this.snapshot, events: [...this.seen],
      reasoningDone: this.reasoningDone, filters: [...this.annotations].map(data => JSON.parse(data)) };
  }
}

function tokens(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function messageShape(message: AssistantMessage) {
  return { stop: verdict(message.stopReason), raw: verdict(message.rawStopReason),
    parts: message.content.slice(0, 12).map(part => known(part.type, types)),
    outputTokens: tokens(message.usage?.output), reasoningTokens: tokens(message.usage?.reasoning) };
}
