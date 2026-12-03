/**
 * Managed Agents multiagent orchestration on camelRun's `delegate` builtin.
 *
 * An agent's `multiagent` block (`multiagent_20261001`, or the older `coordinator`) is stored with the vendor's
 * defaults filled in. A session of such an agent gets one camelRun agent definition per roster entry
 * (`<session agent key>_a<i>` for a rostered agent, `_self` for the coordinator's copy, `_inline` for agents the
 * coordinator defines), and its camelRun agent a `delegateRoster` that lets `delegate` / `spawn_agent` start only those.
 * Each child the coordinator starts is a session thread (`sthr_<handle suffix>`); `mapping.ts` turns the delegate tool
 * calls into the thread events of the primary stream, and each child's own history into its thread's events.
 *
 * Explicit 400s, never a silent downgrade: dynamic workflows (on by default on `multiagent_20261001`, so the block must
 * say `workflows: {"type": "disabled"}`), the advisor, and any roster member (or, for `self` and inline agents, the
 * coordinator itself) whose tools would need the session's client mid-thread: custom tools and `always_ask` policies.
 * camelRun's child agents cannot hand a custom tool call or a confirmation to the session's client yet, and a child
 * that ran an `always_ask` tool without asking would widen the agent's policy.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DELEGATE_TOOL_NAMES, delegateHandleId, definitionOfChildKey, type DelegateRoster } from "../../lib/delegate-roster.ts";
import { compatIO, invalid, notSupported, runCompat } from "./errors.ts";
import { sessionAgentSnapshot, TOOLSET_TYPE, type Json } from "./mapping.ts";

export const MULTIAGENT_TYPE = "multiagent_20261001";
export const COORDINATOR_TYPE = "coordinator";
/** Up to 20 roster entries, at most one `self`. */
export const MAX_ROSTER = 20;
/** At most 25 child threads per session (Managed Agents' limit; idle ones count until archived). */
export const MAX_CHILD_THREADS = 25;

const isAgentId = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/)));

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A roster entry as stored before resolution: `{type: "agent", id, version?}` or `{type: "self"}`. */
function parseEntry(raw: unknown, where: string, allowAdvisor: boolean): Json {
  if (typeof raw === "string") {
    if (!isAgentId(raw)) throw invalid(`${where}: '${raw}' is not an agent id`);
    return { type: "agent", id: raw };
  }
  if (!isObj(raw)) throw invalid(`${where}: expected an agent id, {type: "agent", id, version?} or {type: "self"}`);
  if (raw.type === "self") {
    if (Object.keys(raw).some((k) => k !== "type")) throw invalid(`${where}: {type: "self"} takes no other field`);
    return { type: "self" };
  }
  if (raw.type === "agent") {
    if (!isAgentId(raw.id)) throw invalid(`${where}.id: expected an agent id`);
    if (raw.version !== undefined && raw.version !== null && (!Number.isInteger(raw.version) || (raw.version as number) < 1)) {
      throw invalid(`${where}.version: expected a positive integer`);
    }
    return raw.version === undefined || raw.version === null ? { type: "agent", id: raw.id } : { type: "agent", id: raw.id, version: raw.version };
  }
  if (raw.type === "advisor" && allowAdvisor) throw notSupported(`${where}: the advisor (camelRun has no advisor thread)`);
  throw invalid(`${where}: unknown roster entry type '${String(raw.type)}'`);
}

function parseEntries(raw: unknown, where: string, allowAdvisor: boolean): Json[] {
  if (!Array.isArray(raw)) throw invalid(`${where}: expected an array`);
  if (raw.length > MAX_ROSTER) throw invalid(`${where}: at most ${MAX_ROSTER} agents`);
  const entries = raw.map((e, i) => parseEntry(e, `${where}[${i}]`, allowAdvisor));
  if (entries.filter((e) => e.type === "self").length > 1) throw invalid(`${where}: at most one {type: "self"} entry`);
  const ids = entries.filter((e) => e.type === "agent").map((e) => e.id as string);
  if (new Set(ids).size !== ids.length) throw invalid(`${where}: an agent is listed twice (one rostered agent can be spawned many times)`);
  return entries;
}

function toggle(raw: unknown, where: string): { type: "enabled" | "disabled" } {
  if (!isObj(raw) || (raw.type !== "enabled" && raw.type !== "disabled")) throw invalid(`${where}: expected {type: "enabled"} or {type: "disabled"}`);
  return { type: raw.type };
}

/**
 * Validates a `multiagent` request field and merges it into the stored block as Managed Agents does: `null` removes
 * it; a change of type replaces the whole block; on the same `multiagent_20261001` type each member sent is merged
 * (a member of another `type` replaces the stored one, a key sent as `null` takes its default, `predefined_agents`
 * replaces the list). Roster entries come back unresolved: `resolveMultiagent` pins their versions.
 */
export function normalizeMultiagent(raw: unknown, stored: Json | null): Json | null {
  if (raw === undefined) return stored;
  if (raw === null) return null;
  if (!isObj(raw)) throw invalid("multiagent: expected an object or null");
  if (raw.type === COORDINATOR_TYPE) {
    for (const k of Object.keys(raw)) if (k !== "type" && k !== "agents") throw invalid(`Failed to parse request body: unknown field "multiagent.${k}"`);
    const agents = parseEntries(raw.agents, "multiagent.agents", true);
    if (agents.length === 0) throw invalid("multiagent.agents: list 1 to 20 agents");
    return { type: COORDINATOR_TYPE, agents };
  }
  if (raw.type !== MULTIAGENT_TYPE) throw invalid(`multiagent.type: expected '${MULTIAGENT_TYPE}' or '${COORDINATOR_TYPE}'`);
  for (const k of Object.keys(raw)) {
    if (!["type", "advisor", "subagents", "workflows"].includes(k)) throw invalid(`Failed to parse request body: unknown field "multiagent.${k}"`);
  }
  const base = stored?.type === MULTIAGENT_TYPE ? stored : null;

  // advisor: disabled by default.
  let advisor: Json = (base?.advisor as Json | undefined) ?? { type: "disabled" };
  if (raw.advisor === null) advisor = { type: "disabled" };
  else if (raw.advisor !== undefined) {
    if (!isObj(raw.advisor)) throw invalid("multiagent.advisor: expected an object");
    if (raw.advisor.type === "enabled") throw notSupported("multiagent.advisor (camelRun has no advisor thread); send {\"type\": \"disabled\"}");
    if (raw.advisor.type !== "disabled") throw invalid("multiagent.advisor.type: expected 'enabled' or 'disabled'");
    advisor = { type: "disabled" };
  }

  // workflows: enabled by default on this type, and camelRun runs no workflow runs.
  let workflows: Json | null = (base?.workflows as Json | undefined) ?? null;
  if (raw.workflows === null) workflows = null;
  else if (raw.workflows !== undefined) {
    if (!isObj(raw.workflows)) throw invalid("multiagent.workflows: expected an object");
    if (raw.workflows.type === "disabled") workflows = { type: "disabled" };
    else if (raw.workflows.type !== "enabled") throw invalid("multiagent.workflows.type: expected 'enabled' or 'disabled'");
    else workflows = null;
  }
  if (!workflows) {
    throw notSupported(
      "multiagent.workflows (dynamic workflow runs). They are on by default on multiagent_20261001, so send " +
        "\"workflows\": {\"type\": \"disabled\"}; the subagents roster is supported",
    );
  }

  // subagents: enabled by default, with inline agents enabled and an empty roster.
  const storedSub = base?.subagents as Json | undefined;
  let subagents: Json;
  const sentSub = raw.subagents;
  if (sentSub === undefined && storedSub) subagents = storedSub;
  else if (sentSub === undefined || sentSub === null) subagents = { inline_agents: { type: "enabled" }, predefined_agents: [], type: "enabled" };
  else {
    if (!isObj(sentSub)) throw invalid("multiagent.subagents: expected an object");
    if (sentSub.type === "disabled") {
      if (Object.keys(sentSub).some((k) => k !== "type")) throw invalid("multiagent.subagents: {type: \"disabled\"} takes no other field");
      subagents = { type: "disabled" };
    } else if (sentSub.type === "enabled") {
      for (const k of Object.keys(sentSub)) {
        if (!["type", "inline_agents", "predefined_agents"].includes(k)) throw invalid(`Failed to parse request body: unknown field "multiagent.subagents.${k}"`);
      }
      const prev = storedSub?.type === "enabled" ? storedSub : null;
      const inline = sentSub.inline_agents === undefined
        ? ((prev?.inline_agents as Json | undefined) ?? { type: "enabled" })
        : sentSub.inline_agents === null ? { type: "enabled" } : toggle(sentSub.inline_agents, "multiagent.subagents.inline_agents");
      const predefined = sentSub.predefined_agents === undefined
        ? ((prev?.predefined_agents as Json[] | undefined) ?? [])
        : sentSub.predefined_agents === null ? [] : parseEntries(sentSub.predefined_agents, "multiagent.subagents.predefined_agents", false);
      if (inline.type === "disabled" && predefined.length === 0) {
        throw invalid("multiagent.subagents: with inline_agents disabled, list at least one agent in predefined_agents");
      }
      subagents = { inline_agents: inline, predefined_agents: predefined, type: "enabled" };
    } else throw invalid("multiagent.subagents.type: expected 'enabled' or 'disabled'");
  }
  return { advisor, subagents, type: MULTIAGENT_TYPE, workflows };
}

/** The roster entries of a stored block, and whether the coordinator may define agents itself. */
export function rosterOf(block: Json | null | undefined): { entries: Json[]; inline: boolean } {
  if (!block) return { entries: [], inline: false };
  if (block.type === COORDINATOR_TYPE) return { entries: (block.agents as Json[]) ?? [], inline: false };
  const sub = block.subagents as Json | undefined;
  if (!sub || sub.type !== "enabled") return { entries: [], inline: false };
  return { entries: (sub.predefined_agents as Json[]) ?? [], inline: (sub.inline_agents as Json | undefined)?.type === "enabled" };
}

/** Whether a session of this agent delegates at all. */
export function delegates(block: Json | null | undefined): boolean {
  const r = rosterOf(block);
  return r.entries.length > 0 || r.inline;
}

/**
 * Why an agent's threads cannot run as camelRun child agents, or null. A child runs its tools without the session's
 * client, so a custom tool or an `always_ask` policy (the MCP toolset's default) would either stall or run unasked.
 */
export function delegationBlocker(agent: Json): string | null {
  for (const t of (agent.tools as Json[]) ?? []) {
    if (t.type === "custom") return `custom tool '${String(t.name)}'`;
    const ask = (c: Json) => (c.permission_policy as Json | undefined)?.type === "always_ask";
    if (t.type === TOOLSET_TYPE) {
      const c = ((t.configs as Json[]) ?? []).find((x) => x.enabled && ask(x));
      if (c) return `always_ask on '${String(c.name)}'`;
    } else if (t.type === "mcp_toolset") {
      const def = (t.default_config ?? {}) as Json;
      if (def.enabled !== false && ask(def)) return `always_ask on mcp_toolset '${String(t.mcp_server_name)}' (the MCP toolset's default policy)`;
      const c = ((t.configs as Json[]) ?? []).find((x) => x.enabled && ask(x));
      if (c) return `always_ask on '${String(t.mcp_server_name)}.${String(c.name)}'`;
    }
  }
  return null;
}

const BLOCKER_HINT =
  "camelRun runs delegated threads as child agents that cannot hand custom tool calls or confirmations to the session's " +
  "client yet; set those tools to always_allow or leave them off agents that threads run";

/**
 * Pins each rostered agent's version (the latest at save time when none is given, whether the entry was an id string or
 * an object without `version`) and checks the roster against the coordinator `agent`: every agent exists, has no
 * `multiagent` of its own, is not the coordinator itself (that is `{type: "self"}`), and can run as a camelRun child;
 * names are unique across the roster (a `self` entry is listed under the coordinator's name).
 */
export function resolveMultiagent(
  block: Json | null,
  agent: Json,
  lookup: (id: string, version?: number) => Promise<Json | null>,
): Promise<Json | null> {
  return runCompat(resolveRoster(block, agent, lookup));
}

const resolveRoster = Effect.fn("Multiagent.resolveRoster")(function*(
  block: Json | null,
  agent: Json,
  lookup: (id: string, version?: number) => Promise<Json | null>,
) {
  if (!block) return null;
  const { entries, inline } = rosterOf(block);
  const where = block.type === COORDINATOR_TYPE ? "multiagent.agents" : "multiagent.subagents.predefined_agents";
  const names = new Set<string>();
  const resolved: Json[] = [];
  for (const [i, e] of entries.entries()) {
    if (e.type === "self") {
      if (names.has(String(agent.name))) return yield* Effect.fail(invalid(`${where}[${i}]: agent names must be unique across the roster ('${String(agent.name)}', the coordinator's name, is listed for {type: "self"})`));
      names.add(String(agent.name));
      resolved.push({ type: "self" });
      continue;
    }
    if (agent.id && e.id === agent.id) return yield* Effect.fail(invalid(`${where}[${i}]: list the agent itself as {type: "self"}`));
    const found = yield* compatIO(() => lookup(e.id as string, e.version as number | undefined));
    if (!found) return yield* Effect.fail(invalid(`${where}[${i}]: agent '${String(e.id)}'${e.version ? ` version ${String(e.version)}` : ""} not found`));
    if (found.multiagent) {
      return yield* Effect.fail(invalid(`${where}[${i}]: agent '${String(e.id)}' has its own multiagent configuration; only one level of delegation is allowed`));
    }
    const blocker = delegationBlocker(found);
    if (blocker) return yield* Effect.fail(notSupported(`${where}[${i}]: agent '${String(e.id)}' has ${blocker}; ${BLOCKER_HINT}`));
    const name = String(found.name);
    if (name === "self") return yield* Effect.fail(invalid(`${where}[${i}]: an agent in the roster cannot be named 'self'`));
    if (names.has(name)) return yield* Effect.fail(invalid(`${where}[${i}]: agent names must be unique across the roster ('${name}')`));
    names.add(name);
    resolved.push({ id: found.id, type: "agent", version: found.version });
  }
  if (entries.some((e) => e.type === "self") || inline) {
    const blocker = delegationBlocker(agent);
    if (blocker) {
      return yield* Effect.fail(notSupported(`multiagent: the coordinator has ${blocker}, and its {type: "self"} copies and inline agents run its tools; ${BLOCKER_HINT}`));
    }
  }
  if (block.type === COORDINATOR_TYPE) return { agents: resolved, type: COORDINATOR_TYPE };
  return { ...block, subagents: { ...(block.subagents as Json), predefined_agents: resolved } };
});

/** One roster entry of a session: the definition its threads are made from. */
export interface SessionRosterEntry {
  /** camelRun definition slug. */
  slug: string;
  kind: "agent" | "self" | "inline";
  /** The thread's `agent_name`. */
  name: string;
  /** The session thread agent snapshot (`BetaManagedAgentsSessionThreadAgent`). */
  agent: Json;
  description: string | null;
}

/** The session's roster: definitions to create, the camelRun `delegateRoster`, and the note added to the instructions. */
export function sessionRoster(camelKey: string, coordinator: Json, rostered: Json[]): { entries: SessionRosterEntry[]; roster: DelegateRoster } {
  const { entries, inline } = rosterOf(coordinator.multiagent as Json | null);
  const self = { ...sessionAgentSnapshot({ ...coordinator, multiagent: null }) };
  const out: SessionRosterEntry[] = [];
  let a = 0;
  for (const e of entries) {
    if (e.type === "self") {
      out.push({ slug: `${camelKey}_self`, kind: "self", name: String(coordinator.name), agent: self, description: (coordinator.description as string | null) ?? null });
    } else {
      const found = rostered.find((r) => r.id === e.id && r.version === e.version);
      if (!found) throw invalid(`multiagent: agent '${String(e.id)}' version ${String(e.version)} not found`);
      out.push({ slug: `${camelKey}_a${a++}`, kind: "agent", name: String(found.name), agent: sessionAgentSnapshot(found), description: (found.description as string | null) ?? null });
    }
  }
  const inlineEntry: SessionRosterEntry | null = inline
    ? { slug: `${camelKey}_inline`, kind: "inline", name: String(coordinator.name), agent: { ...self, type: "inline" }, description: null }
    : null;
  if (inlineEntry) out.push(inlineEntry);
  return {
    entries: out,
    roster: { definitions: out.filter((e) => e.kind !== "inline").map((e) => e.slug), inline: inlineEntry?.slug ?? null },
  };
}

/** Appended to the coordinator's instructions: whom it can delegate to, and how. */
export function rosterNote(entries: SessionRosterEntry[]): string {
  const lines = entries.map((e) => {
    if (e.kind === "inline") return `- \`${e.slug}\`: an agent you define. Pass its system prompt in \`instructions\`; it runs on your model with your tools.`;
    if (e.kind === "self") return `- \`${e.slug}\`: ${e.name}, a copy of yourself (your model, system prompt and tools; it cannot delegate).`;
    return `- \`${e.slug}\`: ${e.name}${e.description ? ` — ${e.description}` : ""}`;
  });
  return [
    "You can hand self-contained tasks to other agents. `delegate` waits for the agent's report; `spawn_agent` returns a handle at once " +
      "(read the report with `wait_agent`, follow up with `send_message`). Name the agent in `definition`; put the whole task in `prompt`. " +
      "Agents see none of your conversation, only the task, so give them the paths, constraints and report format they need. " +
      "They work on this session's workspace repository. The agents:",
    ...lines,
  ].join("\n");
}

/** The camelRun builtin tools the coordinator gets for delegation. */
export const DELEGATE_BUILTIN_TOOLS: readonly string[] = DELEGATE_TOOL_NAMES;

/** A thread id for a child: `sthr_` and its handle's suffix. */
export function childThreadId(handleId: string): string {
  return `sthr_${handleId.replace(/^sub_/, "")}`;
}

/** The handle a thread id stands for, or null when it is not a child thread id. */
export function handleOfThread(threadId: string): string | null {
  const m = /^sthr_([0-9a-f]{16})$/.exec(threadId);
  return m ? `sub_${m[1]}` : null;
}

/** A `children` row of the session's camelRun agent (`AgentDO.listChildAgents`). */
export interface ChildRow {
  id: string;
  childAgentId: string;
  childAgentKey: string;
  parentRunId: string | null;
  status: string;
  result: unknown;
}

/** The roster entry a child was made from, by its key (`rosterChildKey`). */
export function entryOfChild(entries: SessionRosterEntry[], child: Pick<ChildRow, "childAgentKey">): SessionRosterEntry | null {
  const slug = definitionOfChildKey(child.childAgentKey);
  return slug ? (entries.find((e) => e.slug === slug) ?? null) : null;
}

export { delegateHandleId };

/**
 * An imported agent's `multiagent` (Anthropic returns it with every member filled in): the subagents roster is kept,
 * dynamic workflows and the advisor are turned off and named in `dropped`. Roster entries keep their agent ids and
 * versions (the importer keeps Anthropic's ids); each session checks the roster again when it starts.
 */
export function importMultiagent(raw: unknown): { block: Json | null; dropped: string[] } {
  if (!isObj(raw)) return { block: null, dropped: [] };
  const dropped: string[] = [];
  let input: Json = raw;
  if (raw.type === MULTIAGENT_TYPE) {
    input = { ...raw };
    if (!isObj(raw.workflows) || raw.workflows.type !== "disabled") {
      dropped.push("dynamic workflows dropped (camelRun runs no workflow runs): imported with workflows disabled");
      input.workflows = { type: "disabled" };
    }
    if (isObj(raw.advisor) && raw.advisor.type === "enabled") {
      dropped.push("advisor dropped (camelRun has no advisor thread)");
      input.advisor = { type: "disabled" };
    }
  } else if (raw.type === COORDINATOR_TYPE && Array.isArray(raw.agents)) {
    const agents = (raw.agents as unknown[]).filter((a) => !(isObj(a) && a.type === "advisor"));
    if (agents.length !== raw.agents.length) dropped.push("advisor dropped (camelRun has no advisor thread)");
    input = { agents, type: COORDINATOR_TYPE };
  }
  return { block: normalizeMultiagent(input, null), dropped };
}
