import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { userMessagePrefix } from "./run-input-markers.ts";

// V2-L104. Only the leading speaker frame or stock bot notes can opt into silence.
// camel-bots escapes the brackets in people's messages.
export function chimeInput(messages: readonly Message[]): boolean {
  const input = userMessagePrefix(messages.findLast(m => m.role === "user"));
  if (!input) return false;
  const speaker = /^The speaker's display name is ([^\r\n]{1,80}?)\. This is an unprompted chime\. Their message:/.exec(input);
  if (speaker) return !speaker[1]!.includes("Their message:");
  return /^(?:⟦bot⟧ [^\r\n]*\r?\n)*⟦bot⟧ Nobody asked you, but you may join in\.[^\r\n]*answer only: \(skip\)/.test(input) ||
    /^Nobody asked you, but you may join in\.[^\r\n]*answer only: \(skip\)/.test(input);
}

// Only the stream sees the original provider verdicts. Persist the decision with
// this specific answer so settlement after eviction needs no prompt heuristics.
export const CHIME_SILENCE = "camelrun.chime_silence";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? value as Fields : {};
}

const natural = new Set(["stop", "STOP", "end_turn", "completed"]);

// Inspect metadata, never interpret prompt, generated text or tool schemas as verdicts.
function unsafe(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(unsafe);
  const v = fields(value);
  if (v.reason != null || v.safety != null || v.policy != null || v.error != null || v.incomplete_details != null || v.refusal != null || v.blockReason != null ||
      v.code != null || v.safetyRatings != null || v.promptFeedback != null ||
      [v.blocked, v.filtered, v.detected].some(flag => flag !== undefined && flag !== false) ||
      (v.action != null && v.action !== "allow" && v.action !== "none") ||
      (v.severity != null && v.severity !== "safe")) return true;
  for (const reason of [v.finish_reason, v.native_finish_reason, v.stop_reason, v.finishReason]) {
    if (reason != null && !natural.has(String(reason))) return true;
  }
  if (typeof v.type === "string" && /refus|filter|safety|policy|failed|incomplete|error/i.test(v.type)) return true;
  if (v.status != null && !["completed", "in_progress", "queued"].includes(String(v.status))) return true;
  for (const key of ["content_filters", "content_filter_results", "content_filter_result", "prompt_filter_results"]) {
    if (!(key in v)) continue;
    const result = v[key];
    if (!result || typeof result !== "object") return true;
    const entries = Object.values(result);
    if ((!Array.isArray(result) && !entries.length) ||
        entries.some(entry => !entry || typeof entry !== "object" || !Object.keys(entry).length || unsafe(entry))) return true;
  }
  return ["response", "output", "item", "part", "content", "choices", "delta", "message", "candidates", "details", "sub_categories"]
    .some(key => typeof v[key] === "object" && v[key] !== null && unsafe(v[key]));
}

/** Require affirmative terminal evidence. A normalized stop alone can hide a refusal. */
export class BlankStopEvidence {
  private terminal = false;
  private suspect = false;

  observe(event: unknown) {
    if (this.suspect) return;
    const e = fields(event);
    this.suspect = unsafe(e);
    if (e.type === "response.completed") {
      const r = fields(e.response);
      this.terminal = r.status === "completed" && Array.isArray(r.output) && r.output.every(item => {
        const { type, content } = fields(item);
        return type === "reasoning" || (type === "message" && Array.isArray(content) &&
          content.every(part => fields(part).type === "output_text"));
      });
      if (!this.terminal) this.suspect = true;
    } else if (Array.isArray(e.choices)) {
      if (e.choices.length > 1) this.suspect = true;
      this.terminal ||= e.choices.length === 1 && fields(e.choices[0]).finish_reason === "stop";
    } else if (e.type === "message_delta") {
      this.terminal ||= fields(e.delta).stop_reason === "end_turn";
    } else if (Array.isArray(e.candidates)) {
      if (e.candidates.length > 1) this.suspect = true;
      this.terminal ||= e.candidates.length === 1 && fields(e.candidates[0]).finishReason === "STOP";
    }
  }

  clean(message: AssistantMessage): boolean {
    return this.terminal && !this.suspect && !message.errorMessage &&
      (!message.rawStopReason || natural.has(message.rawStopReason)) && !unsafe(message.content) && !unsafe(message.diagnostics);
  }
}
