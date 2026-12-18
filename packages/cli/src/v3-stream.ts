import { setTimeout as sleep } from "node:timers/promises";
import type { AgentEvent } from "@camelai/run";
import type { CamelRunV3, RequestOptions, Run } from "@camelai/run/v3";
import { errorText, exitCode, streamDisplay, type Io } from "./cli.ts";
import { isTerminalEvent, TERMINAL } from "./task.ts";

interface EventPage {
  events: AgentEvent[];
  nextAfter: number;
  nextCursor: string | null;
  scope: unknown;
  coverage: unknown;
}

type StreamRun = Pick<Run, "id" | "status" | "error" | "text" | "inputs"> & {
  handedOff?: boolean;
  handoff?: { tool: string; callId: string; at: number };
};

// Keep the preview, tool names and replies safe to write directly to a terminal.
export function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, char => char === "\n" || char === "\t" ? char : "");
}

function displayLine(value: unknown) {
  if (typeof value !== "string" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(value)) return;
  const line = value.replace(/\s+/g, " ").trim();
  return line && line.length <= 500 ? line : undefined;
}

// Sanitize older servers' display fields, including the JSON fallback. Leave --json untouched.
type Prompt = Run["inputs"][number]["prompt"];
function displayPrompt(prompt: Prompt): Prompt {
  if (!prompt || typeof prompt !== "object") return prompt;
  const { summary, person, ...rest } = prompt;
  const id = person?.id;
  if (typeof id !== "string" || !id.trim() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(id)) {
    return { ...rest, summary: displayLine(summary) };
  }
  return { ...rest, summary: displayLine(summary), person: { id, name: displayLine(person?.name) } };
}

export function requesterLabel(raw: Prompt) {
  const prompt = displayPrompt(raw);
  const person = typeof prompt === "object" ? prompt.person : undefined;
  if (!person) return "";
  const { id, name } = person;
  return "  Requested by " + (name && name !== id ? name + " (" + id + ")" : id);
}

export function eventLine(event: AgentEvent) {
  return plain(`#${event.seq} ${event.runId ?? "-"} ${event.type} ${JSON.stringify(event.data ?? {})}`);
}

/** v3 serves JSON event pages. nextCursor drains a backlog, nextAfter resumes even an empty poll. */
export async function streamV3(client: CamelRunV3, session: string, options: {
  query?: RequestOptions["query"]; run?: Record<string, unknown>; json: boolean;
}, io: Io): Promise<number> {
  const { query, json } = options;
  const id = options.run ? options.run.id : query?.runId;
  const runId = typeof id === "string" ? id : undefined;
  if (!runId && (options.run || id !== undefined)) {
    throw new Error("Expected a run ID to follow");
  }
  let after = options.run ? 0 : query?.after ?? 0;
  if (after !== "latest" && (!/^\d+$/.test(String(after)) || !Number.isSafeInteger(Number(after)))) {
    throw new Error("Expected --after to be a non-negative sequence or latest");
  }
  const display = options.run && streamDisplay({
    ...io, write: text => io.write(plain(text)), err: text => io.err(plain(text)),
    preview: text => io.preview?.(plain(text)),
  }, json);
  let run = options.run as StreamRun | undefined;
  let first = true;
  let recheckPause = false;
  try {
    for (;;) {
      const page = await client.request<EventPage>("list_events", {
        params: { session }, query: { ...(!options.run && query), runId, after },
      });
      let cursor = after === "latest" ? 0 : Number(after);
      if (!Number.isSafeInteger(page.nextAfter) || page.nextAfter < cursor ||
        (page.nextCursor != null && page.nextAfter === cursor)) {
        throw new Error("Invalid event cursor returned by camelRun");
      }
      if (first && !display && !json) {
        io.out(plain(`scope ${JSON.stringify(page.scope)}  coverage ${JSON.stringify(page.coverage)}`));
      }
      first = false;
      let sawEnd = false;
      for (const event of page.events) {
        if (event.seq <= cursor || (runId && event.runId !== runId)) continue;
        cursor = event.seq;
        // A different client can answer during replay. Keep this across pages
        // even if the resume event has already fallen out of the event window.
        if (run?.status === "input_required") recheckPause = true;
        if (display) display.show(event);
        else if (json) io.out(JSON.stringify(event));
        else io.out(eventLine(event));
        if (isTerminalEvent(event)) sawEnd = true;
      }
      after = page.nextAfter;
      if (page.nextCursor != null) continue;
      // Drain after each settled snapshot. A pause is final only if no new
      // events for this run were replayed since the last status read.
      if (run && TERMINAL.has(run.status) && !recheckPause) break;
      if (runId && (recheckPause || sawEnd || page.events.length === 0)) {
        // We now have a run ID even when the original lookup used by=idempotency-key.
        const { sessionToken: _, ...current } = await client.request<StreamRun & { sessionToken?: string }>("get_session_run", {
          params: { session, runId },
          query: options.run ? { include: query?.include, responseOffset: query?.responseOffset } : undefined,
        });
        if (current.id !== runId || !current.status) throw new Error("Invalid run returned by camelRun");
        run = current;
        recheckPause = false;
        if (TERMINAL.has(run.status)) continue;
      }
      await sleep(page.events.length ? 250 : 1000);
    }
  } finally {
    display?.finish(run);
  }
  if (display && json) io.out(JSON.stringify({ type: "run", run }));
  if (!json && run.handedOff === true && run.handoff) {
    const { tool, callId, at } = run.handoff;
    io.err(plain(`Run ${run.id} handed off via ${tool} (call ${callId}, ${new Date(at).toUTCString()})`));
  }
  if (!json && run.status !== "completed") {
    io.err(plain(`Run ${run.id}: ${run.status}${run.error ? `: ${errorText(run)}` : ""}`));
    if (run.status === "input_required") {
      for (const { id, prompt: raw, status } of run.inputs ?? []) {
        if (status && status !== "pending") continue;
        const prompt = displayPrompt(raw);
        const text = typeof prompt === "string" ? prompt : prompt?.question ?? prompt?.message;
        const summary = text && typeof prompt === "object" && typeof prompt?.summary === "string" && prompt.summary
          ? " " + prompt.summary : "";
        const choices = text && typeof prompt === "object" && prompt?.options ? " " + JSON.stringify(prompt.options) : "";
        io.err(plain(`inputId ${id}  ${text ?? JSON.stringify(prompt ?? {})}${summary}${choices}${requesterLabel(prompt)}`));
      }
    }
  }
  return exitCode(run);
}
