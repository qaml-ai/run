/**
 * Managed Agents multiagent orchestration on camelRun's native `delegate` and `workflows` builtins.
 *
 * An agent's `multiagent` block (`multiagent_20261001`, or the older `coordinator`) is stored with the vendor's
 * defaults filled in. A session of such an agent gets one camelRun agent definition per roster entry:
 * - subagents: `<session agent key>_a<i>` for a rostered agent, `_self` for the coordinator's copy, `_inline` for
 *   agents the coordinator defines (`delegateRoster`).
 * - workflows: `<session agent key>_w<i>`, `_wself`, `_winline` (`workflowRoster`), backed by camelRun's native
 *   workflow fan-out engine (`run_workflow` / `get_workflow` / `stop_workflow`).
 * Each child the coordinator or workflow starts is a session thread (`sthr_<handle suffix>`); `mapping.ts` turns the
 * delegate tool calls and native `workflow_*` events into CMA `session.thread_*` and `workflow_run.*` events.
 *
 * Explicit 400s, never a silent downgrade: the advisor, and any roster member (or, for `self` and inline agents, the
 * coordinator itself) whose tools would need the session's client mid-thread: custom tools and `always_ask` policies.
 */
import { DELEGATE_TOOL_NAMES, delegateHandleId, definitionOfChildKey, type DelegateRoster } from "../../lib/delegate-roster.ts";
import { invalid, notSupported } from "./errors.ts";
import { effectiveToolsetConfigs, sessionAgentSnapshot, TOOLSET_TYPE, type Json } from "./mapping.ts";

export const MULTIAGENT_TYPE = "multiagent_20261001";
export const COORDINATOR_TYPE = "coordinator";
/** Up to 20 roster entries, at most one `self`. */
export const MAX_ROSTER = 20;
/** At most 25 child threads per session (Managed Agents' limit; idle ones count until archived). */
export const MAX_CHILD_THREADS = 25;

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A roster entry as stored before resolution: `{type: "agent", id, version?}` or `{type: "self"}`. */
function parseEntry(raw: unknown, where: string, allowAdvisor: boolean): Json {
  if (typeof raw === "string") {
    if (!AGENT_ID_RE.test(raw)) throw invalid(`${where}: '${raw}' is not an agent id`);
    return { type: "agent", id: raw };
  }
  if (!isObj(raw)) throw invalid(`${where}: expected an agent id, {type: "agent", id, version?} or {type: "self"}`);
  if (raw.type === "self") {
    if (Object.keys(raw).some((k) => k !== "type")) throw invalid(`${where}: {type: "self"} takes no other field`);
    return { type: "self" };
  }
  if (raw.type === "agent") {
    if (typeof raw.id !== "string" || !AGENT_ID_RE.test(raw.id)) throw invalid(`${where}.id: expected an agent id`);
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

  const parseRosterBlock = (sent: unknown, storedMember: Json | undefined, where: string): Json => {
    if (sent === undefined && storedMember) return storedMember;
    if (sent === undefined || sent === null) return { inline_agents: { type: "enabled" }, predefined_agents: [], type: "enabled" };
    if (!isObj(sent)) throw invalid(`${where}: expected an object`);
    if (sent.type === "disabled") {
      if (Object.keys(sent).some((k) => k !== "type")) throw invalid(`${where}: {type: "disabled"} takes no other field`);
      return { type: "disabled" };
    }
    if (sent.type === "enabled") {
      for (const k of Object.keys(sent)) {
        if (!["type", "inline_agents", "predefined_agents"].includes(k)) throw invalid(`Failed to parse request body: unknown field "${where}.${k}"`);
      }
      const prev = storedMember?.type === "enabled" ? storedMember : null;
      const inline = sent.inline_agents === undefined
        ? ((prev?.inline_agents as Json | undefined) ?? { type: "enabled" })
        : sent.inline_agents === null ? { type: "enabled" } : toggle(sent.inline_agents, `${where}.inline_agents`);
      const predefined = sent.predefined_agents === undefined
        ? ((prev?.predefined_agents as Json[] | undefined) ?? [])
        : sent.predefined_agents === null ? [] : parseEntries(sent.predefined_agents, `${where}.predefined_agents`, false);
      if (inline.type === "disabled" && predefined.length === 0) {
        throw invalid(`${where}: with inline_agents disabled, list at least one agent in predefined_agents`);
      }
      return { inline_agents: inline, predefined_agents: predefined, type: "enabled" };
    }
    throw invalid(`${where}.type: expected 'enabled' or 'disabled'`);
  };

  // workflows and subagents: both enabled by default on multiagent_20261001 with inline agents enabled.
  const workflows = parseRosterBlock(raw.workflows, base?.workflows as Json | undefined, "multiagent.workflows");
  const subagents = parseRosterBlock(raw.subagents, base?.subagents as Json | undefined, "multiagent.subagents");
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

/** The workflow roster entries of a stored `multiagent_20261001` block, and whether inline workflow agents are enabled. */
export function workflowRosterOf(block: Json | null | undefined): { entries: Json[]; inline: boolean } {
  if (!block || block.type !== MULTIAGENT_TYPE) return { entries: [], inline: false };
  const wf = block.workflows as Json | undefined;
  if (!wf || wf.type !== "enabled") return { entries: [], inline: false };
  return { entries: (wf.predefined_agents as Json[]) ?? [], inline: (wf.inline_agents as Json | undefined)?.type === "enabled" };
}

/** Whether a session of this agent delegates at all (subagents). */
export function delegates(block: Json | null | undefined): boolean {
  const r = rosterOf(block);
  return r.entries.length > 0 || r.inline;
}

/** Whether a session of this agent has dynamic workflows enabled. */
export function usesWorkflows(block: Json | null | undefined): boolean {
  const r = workflowRosterOf(block);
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
      const c = effectiveToolsetConfigs(t).find((x) => x.enabled && ask(x));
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
export async function resolveMultiagent(
  block: Json | null,
  agent: Json,
  lookup: (id: string, version?: number) => Promise<Json | null>,
): Promise<Json | null> {
  if (!block) return null;

  const resolveList = async (entries: Json[], inline: boolean, where: string): Promise<Json[]> => {
    const names = new Set<string>();
    const resolved: Json[] = [];
    const prefetched = await Promise.all(
      entries.map(async (e): Promise<{ ok: true; found: Json | null } | { ok: false; err: unknown } | null> => {
        if (e.type === "self" || (agent.id && e.id === agent.id)) return null;
        try {
          return { ok: true, found: await lookup(e.id as string, e.version as number | undefined) };
        } catch (err) {
          return { ok: false, err };
        }
      }),
    );
    for (const [i, e] of entries.entries()) {
      if (e.type === "self") {
        if (names.has(String(agent.name))) throw invalid(`${where}[${i}]: agent names must be unique across the roster ('${String(agent.name)}', the coordinator's name, is listed for {type: "self"})`);
        names.add(String(agent.name));
        resolved.push({ type: "self" });
        continue;
      }
      if (agent.id && e.id === agent.id) throw invalid(`${where}[${i}]: list the agent itself as {type: "self"}`);
      const item = prefetched[i]!;
      if (!item.ok) throw item.err;
      const found = item.found;
      if (!found) throw invalid(`${where}[${i}]: agent '${String(e.id)}'${e.version ? ` version ${String(e.version)}` : ""} not found`);
      if (found.multiagent) {
        throw invalid(`${where}[${i}]: agent '${String(e.id)}' has its own multiagent configuration; only one level of delegation is allowed`);
      }
      const blocker = delegationBlocker(found);
      if (blocker) throw notSupported(`${where}[${i}]: agent '${String(e.id)}' has ${blocker}; ${BLOCKER_HINT}`);
      const name = String(found.name);
      if (name === "self") throw invalid(`${where}[${i}]: an agent in the roster cannot be named 'self'`);
      if (names.has(name)) throw invalid(`${where}[${i}]: agent names must be unique across the roster ('${name}')`);
      names.add(name);
      resolved.push({ id: found.id, type: "agent", version: found.version });
    }
    if (entries.some((e) => e.type === "self") || inline) {
      const blocker = delegationBlocker(agent);
      if (blocker) {
        throw notSupported(`multiagent: the coordinator has ${blocker}, and its {type: "self"} copies and inline agents run its tools; ${BLOCKER_HINT}`);
      }
    }
    return resolved;
  };

  if (block.type === COORDINATOR_TYPE) {
    const { entries } = rosterOf(block);
    return { agents: await resolveList(entries, false, "multiagent.agents"), type: COORDINATOR_TYPE };
  }
  const sub = rosterOf(block);
  const subResolved = (block.subagents as Json | undefined)?.type === "enabled"
    ? { ...(block.subagents as Json), predefined_agents: await resolveList(sub.entries, sub.inline, "multiagent.subagents.predefined_agents") }
    : block.subagents;
  const wf = workflowRosterOf(block);
  const wfResolved = (block.workflows as Json | undefined)?.type === "enabled"
    ? { ...(block.workflows as Json), predefined_agents: await resolveList(wf.entries, wf.inline, "multiagent.workflows.predefined_agents") }
    : block.workflows;
  return { ...block, subagents: subResolved, workflows: wfResolved };
}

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

/** The session's workflow roster: definitions to create and the camelRun `workflowRoster`. */
export function sessionWorkflowRoster(camelKey: string, coordinator: Json, rostered: Json[]): { entries: SessionRosterEntry[]; roster: DelegateRoster } {
  const { entries, inline } = workflowRosterOf(coordinator.multiagent as Json | null);
  const self = { ...sessionAgentSnapshot({ ...coordinator, multiagent: null }) };
  const out: SessionRosterEntry[] = [];
  let w = 0;
  for (const e of entries) {
    if (e.type === "self") {
      out.push({ slug: `${camelKey}_wself`, kind: "self", name: String(coordinator.name), agent: self, description: (coordinator.description as string | null) ?? null });
    } else {
      const found = rostered.find((r) => r.id === e.id && r.version === e.version);
      if (!found) throw invalid(`multiagent.workflows: agent '${String(e.id)}' version ${String(e.version)} not found`);
      out.push({ slug: `${camelKey}_w${w++}`, kind: "agent", name: String(found.name), agent: sessionAgentSnapshot(found), description: (found.description as string | null) ?? null });
    }
  }
  const inlineEntry: SessionRosterEntry | null = inline
    ? { slug: `${camelKey}_winline`, kind: "inline", name: String(coordinator.name), agent: { ...self, type: "inline" }, description: null }
    : null;
  if (inlineEntry) out.push(inlineEntry);
  return {
    entries: out,
    roster: { definitions: out.filter((e) => e.kind !== "inline").map((e) => e.slug), inline: inlineEntry?.slug ?? null },
  };
}

/** Appended to the coordinator's instructions when dynamic workflows are enabled. */
export function workflowRosterNote(entries: SessionRosterEntry[]): string {
  const lines = entries.map((e) => {
    if (e.kind === "inline") return `- \`${e.slug}\`: an inline workflow agent you define (\`wf.run({ instructions: "..." }, prompt)\` or \`wf.run({ definition: "${e.slug}" }, prompt, { instructions: "..." })\`).`;
    if (e.kind === "self") return `- \`${e.slug}\`: ${e.name}, a copy of yourself.`;
    return `- \`${e.slug}\`: ${e.name}${e.description ? ` — ${e.description}` : ""}`;
  });
  return [
    "You can run dynamic multi-agent workflow programs with `run_workflow` (pass `wait: false` to run in the background, `name`, `description`, `phases`; check progress with `get_workflow`; stop with `stop_workflow`). " +
      "Inside the workflow script, use `wf.run(target, prompt, opts)`, `wf.map(items, fn, { concurrency })`, and `wf.phase(nameOrId, fn)`. " +
      "Each child runs on its own repository branch by default so parallel children never collide. Allowed workflow agents:",
    ...lines,
  ].join("\n");
}

/** The camelRun builtin tools the coordinator gets for delegation. */
export const DELEGATE_BUILTIN_TOOLS: readonly string[] = DELEGATE_TOOL_NAMES;

/** The camelRun builtin tools the coordinator gets for dynamic workflows. */
export const WORKFLOW_BUILTIN_TOOLS: readonly string[] = ["run_workflow", "get_workflow", "stop_workflow"];

/** Maps a native camelRun `wf_...` id to a Managed Agents `wrun_...` workflow run id. */
export function workflowRunIdFor(workflowId: string): string {
  return `wrun_${workflowId.replace(/^wf_/, "")}`;
}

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
  workflowRunId?: string | null;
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
