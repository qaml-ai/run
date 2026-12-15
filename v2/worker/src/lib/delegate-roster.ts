/**
 * A delegate roster: the agents an agent's `delegate` builtin may start, and nothing else.
 *
 * Without a roster (`AgentConfig.delegateRoster` absent) `delegate` and `spawn_agent` take any definition, or none (a
 * copy of the parent), and any model or instructions override, as before. With one, every child is made from a listed
 * definition. The roster refuses `model`, `thinkingLevel`, `sandbox` and `key` overrides. It accepts `instructions`
 * only for the `inline` definition, which requires them as the inline agent's system prompt. The Claude
 * Managed Agents facade sets it from an agent's `multiagent` roster.
 *
 * Under a roster a child's key is `<definition>__<handle suffix>` and its handle is `sub_<hash of the run and tool call>`,
 * so the facade can tell, from a tool call or a `children` row alone, which thread and which roster entry it is.
 */
import { ApiError } from "../types.ts";

export interface DelegateRoster {
  /** Definition slugs a child may be made from (rostered agents and the parent's `self` copy). */
  definitions: string[];
  /** A definition for agents the parent defines itself: its children must be given `instructions`. Null: none. */
  inline: string | null;
}

/** The delegate builtin's tools. */
export const DELEGATE_TOOL_NAMES = ["delegate", "spawn_agent", "send_message", "wait_agent"] as const;

const SLUG_RE = /^[A-Za-z0-9_.-]{1,128}$/;
export const MAX_ROSTER_DEFINITIONS = 21;

export function normalizeDelegateRoster(raw: unknown): DelegateRoster | null {
  if (raw === null) return null;
  const bad = (msg: string) => new ApiError(400, "invalid_request", `delegateRoster: ${msg}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("expected an object or null");
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (k !== "definitions" && k !== "inline") throw bad(`unknown field '${k}'`);
  if (!Array.isArray(r.definitions)) throw bad("definitions must be an array of definition slugs");
  const definitions = [...new Set(r.definitions)];
  if (definitions.length > MAX_ROSTER_DEFINITIONS) throw bad(`at most ${MAX_ROSTER_DEFINITIONS} definitions`);
  for (const d of definitions) if (typeof d !== "string" || !SLUG_RE.test(d)) throw bad(`'${String(d)}' is not a definition slug`);
  const inline = r.inline === undefined || r.inline === null ? null : r.inline;
  if (inline !== null && (typeof inline !== "string" || !SLUG_RE.test(inline))) throw bad("inline must be a definition slug or null");
  if (definitions.length === 0 && inline === null) throw bad("list at least one definition or an inline definition");
  return { definitions: definitions as string[], inline: inline as string | null };
}

/**
 * The handle of a child started by the tool call `callId` of run `runId` under a roster: stable across reruns of the
 * call, and computable by a reader of the parent's history.
 */
export function delegateHandleId(runId: string, callId: string): string {
  // Two 32-bit FNV-1a passes with different offsets: 16 hex characters, no async digest needed.
  const fnv = (s: string, seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  };
  const key = `${runId}\n${callId}`;
  return `sub_${fnv(key, 0x811c9dc5)}${fnv(key, 0x050c5d1f)}`;
}

/** A rostered child's key: its definition, then its handle's suffix. */
export function rosterChildKey(definition: string, handleId: string): string {
  return `${definition}__${handleId.replace(/^sub_/, "")}`;
}

/** The definition a rostered child was made from, read back from its key; null for any other key. */
export function definitionOfChildKey(childKey: string): string | null {
  const at = childKey.lastIndexOf("__");
  return at > 0 && /^[0-9a-f]{16}$/.test(childKey.slice(at + 2)) ? childKey.slice(0, at) : null;
}

/**
 * Refuses a `delegate` / `spawn_agent` call the roster does not allow. The message goes back to the model as the
 * tool's error, so it names what to send instead.
 */
export function assertDelegateAllowed(
  roster: DelegateRoster,
  args: { definition?: string; model?: string; thinkingLevel?: string; sandbox?: unknown; instructions?: string; key?: string },
): string {
  const listed = roster.definitions.join(", ") || "(none)";
  const def = args.definition?.trim();
  if (!def) {
    throw new Error(`Name the agent to delegate to in 'definition': one of ${listed}${roster.inline ? `, or '${roster.inline}' with 'instructions'` : ""}`);
  }
  if (args.model !== undefined && args.model !== null && String(args.model).trim()) {
    throw new Error("'model' is not accepted here: each agent runs on its own model");
  }
  for (const key of ["thinkingLevel", "sandbox"] as const) {
    if (args[key] !== undefined) throw new Error(`'${key}' is not accepted here: the roster fixes the agent settings`);
  }
  if (args.key !== undefined && args.key !== null && String(args.key).trim()) {
    throw new Error("'key' is not accepted here; use send_message with the handle to follow up with an agent");
  }
  const hasInstructions = typeof args.instructions === "string" && args.instructions.trim().length > 0;
  if (def === roster.inline) {
    if (!hasInstructions) throw new Error(`'${def}' runs the system prompt you give it: pass 'instructions'`);
    return def;
  }
  if (!roster.definitions.includes(def)) {
    throw new Error(`'${def}' is not an agent you can delegate to; use one of ${listed}${roster.inline ? `, or '${roster.inline}' with 'instructions'` : ""}`);
  }
  if (hasInstructions) throw new Error(`'${def}' runs with its own system prompt: leave out 'instructions' and put the task in 'prompt'`);
  return def;
}
