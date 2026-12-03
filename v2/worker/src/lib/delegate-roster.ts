/**
 * A delegate roster: the agents an agent's `delegate` builtin may start, and nothing else.
 *
 * Without a roster (`AgentConfig.delegateRoster` absent) `delegate` and `spawn_agent` take any definition, or none (a
 * copy of the parent), and any model or instructions override, as before. With one, every child is made from a listed
 * definition: `definition` is required and must be listed, `model` and `key` are refused, and `instructions` is
 * accepted only for the `inline` definition (where it is required: it is the inline agent's system prompt). The Claude
 * Managed Agents facade sets it from an agent's `multiagent` roster.
 *
 * Under a roster a child's key is `<definition>__<handle suffix>` and its handle is `sub_<hash of the run and tool call>`,
 * so the facade can tell, from a tool call or a `children` row alone, which thread and which roster entry it is.
 */
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import { BadRequestError, ForbiddenError, toApiError } from "../effect/errors.ts";

export interface DelegateRoster {
  /** Definition slugs a child may be made from (rostered agents and the parent's `self` copy). */
  definitions: string[];
  /** A definition for agents the parent defines itself: its children must be given `instructions`. Null: none. */
  inline: string | null;
}

/** The delegate builtin's tools. */
export const DELEGATE_TOOL_NAMES = ["delegate", "spawn_agent", "send_message", "wait_agent"] as const;

export const MAX_ROSTER_DEFINITIONS = 21;

const isSlug = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,128}$/)));
const isArray = Schema.is(Schema.declare<readonly unknown[]>(Array.isArray));
const badRoster = (message: string) => Effect.fail(new SchemaIssue.InvalidValue({ message }));
const rosterShape = Schema.Struct({
  definitions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  inline: Schema.mutableKey(Schema.NullOr(Schema.String)),
});

export const DelegateRosterSchema = Schema.Unknown.pipe(Schema.decodeTo(Schema.NullOr(rosterShape), {
  decode: SchemaGetter.transformEffect<DelegateRoster | null, unknown>((raw) => {
    if (raw === null) return Effect.succeed(null);
    if (!Predicate.isObject(raw)) return badRoster("expected an object or null");
    const unknownKey = Object.keys(raw).find((key) => key !== "definitions" && key !== "inline");
    if (unknownKey !== undefined) return badRoster(`unknown field '${unknownKey}'`);
    if (!isArray(raw.definitions)) return badRoster("definitions must be an array of definition slugs");
    const definitions = [...new Set(raw.definitions)];
    if (definitions.length > MAX_ROSTER_DEFINITIONS) return badRoster(`at most ${MAX_ROSTER_DEFINITIONS} definitions`);
    if (!definitions.every((definition): definition is string => isSlug(definition))) {
      return badRoster(`'${String(definitions.find((d) => !isSlug(d)))}' is not a definition slug`);
    }
    const inline = raw.inline ?? null;
    if (inline !== null && !isSlug(inline)) return badRoster("inline must be a definition slug or null");
    if (definitions.length === 0 && inline === null) return badRoster("list at least one definition or an inline definition");
    return Effect.succeed({ definitions, inline });
  }),
  encode: SchemaGetter.passthroughSubtype<unknown, DelegateRoster | null>(),
}));

const decodeRoster = Schema.decodeUnknownEffect(DelegateRosterSchema);
export const normalizeDelegateRosterEffect = Effect.fn("DelegateRoster.normalize")((raw: unknown) =>
  decodeRoster(raw).pipe(Effect.mapError((error) =>
    new BadRequestError({ code: "invalid_request", message: `delegateRoster: ${error.message}` }),
  )),
);

export function normalizeDelegateRoster(raw: unknown): DelegateRoster | null {
  return Effect.runSync(normalizeDelegateRosterEffect(raw).pipe(Effect.mapError(toApiError)));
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

type DelegateArgs = { definition?: string; model?: string; instructions?: string; key?: string };
const forbidden = (message: string) => new ForbiddenError({ code: "forbidden", message });

export const assertDelegateAllowedEffect = Effect.fn("DelegateRoster.assertAllowed")(function*(
  roster: DelegateRoster, args: DelegateArgs,
) {
  const listed = roster.definitions.join(", ") || "(none)";
  const choices = () => `${listed}${roster.inline ? `, or '${roster.inline}' with 'instructions'` : ""}`;
  const def = args.definition?.trim();
  if (!def) return yield* forbidden(`Name the agent to delegate to in 'definition': one of ${choices()}`);
  if (String(args.model ?? "").trim()) {
    return yield* forbidden("'model' is not accepted here: each agent runs on its own model");
  }
  if (String(args.key ?? "").trim()) {
    return yield* forbidden("'key' is not accepted here; use send_message with the handle to follow up with an agent");
  }
  const hasInstructions = typeof args.instructions === "string" && args.instructions.trim().length > 0;
  if (def === roster.inline) {
    if (!hasInstructions) return yield* forbidden(`'${def}' runs the system prompt you give it: pass 'instructions'`);
    return def;
  }
  if (!roster.definitions.includes(def)) {
    return yield* forbidden(`'${def}' is not an agent you can delegate to; use one of ${choices()}`);
  }
  if (hasInstructions) {
    return yield* forbidden(`'${def}' runs with its own system prompt: leave out 'instructions' and put the task in 'prompt'`);
  }
  return def;
});

/**
 * Refuses a `delegate` / `spawn_agent` call the roster does not allow. The message goes back to the model as the
 * tool's error, so it names what to send instead.
 */
export function assertDelegateAllowed(roster: DelegateRoster, args: DelegateArgs): string {
  return Effect.runSync(assertDelegateAllowedEffect(roster, args).pipe(Effect.mapError((error) => new Error(error.message))));
}
