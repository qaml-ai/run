/**
 * Claude Managed Agents multiagent orchestration on camelRun's delegate builtin, through the official SDK:
 * - the `multiagent` block: vendor defaults, pinned roster versions, update merging, and the explicit 400s
 *   (dynamic workflows, the advisor, depth > 1, roster members that would need the session's client);
 * - a session delegates to a rostered agent: the primary stream and event list carry the thread events (created,
 *   message sent, child running, report received, child idle) and no delegate tool use; the threads list and the
 *   child thread's own events; the coordinator's camelRun agent may start only its roster; deleting the session
 *   removes the roster's definitions.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { assertDelegateAllowed, definitionOfChildKey, delegateHandleId, rosterChildKey } from "../worker/src/lib/delegate-roster.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { assertSameThreadReads } from "./helpers/thread-duration.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-multiagent";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

type Ev = { type: string; id?: string; [k: string]: unknown };

const DISABLED = { type: "disabled" };

describe("Claude Managed Agents compatibility: multiagent", () => {
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let workerUrl = "";
  let tempDir = "";
  let tenantKey = "";
  let client: Anthropic;

  const v2 = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${workerUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${tenantKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-multiagent-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-multiagent-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
        r2_buckets: [
          { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
          { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
        ],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        workflows: [{ name: "cma-multiagent-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-multiagent", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("restricts delegation to the roster, with handles and keys a reader can recompute", () => {
    const roster = { definitions: ["k_a0", "k_self"], inline: "k_inline" };
    assert.equal(assertDelegateAllowed(roster, { definition: "k_a0", prompt: "x" } as never), "k_a0");
    assert.equal(assertDelegateAllowed(roster, { definition: "k_inline", instructions: "You review." }), "k_inline");
    assert.throws(() => assertDelegateAllowed(roster, {}), /Name the agent to delegate to in 'definition': one of k_a0, k_self, or 'k_inline' with 'instructions'/);
    assert.throws(() => assertDelegateAllowed(roster, { definition: "other" }), /'other' is not an agent you can delegate to/);
    assert.throws(() => assertDelegateAllowed(roster, { definition: "k_a0", model: "mock/fast" }), /'model' is not accepted here/);
    assert.throws(() => assertDelegateAllowed(roster, { definition: "k_a0", key: "mine" }), /'key' is not accepted here/);
    assert.throws(() => assertDelegateAllowed(roster, { definition: "k_a0", instructions: "be someone else" }), /runs with its own system prompt/);
    assert.throws(() => assertDelegateAllowed(roster, { definition: "k_inline" }), /pass 'instructions'/);
    const handle = delegateHandleId("run_1", "call_1");
    assert.match(handle, /^sub_[0-9a-f]{16}$/);
    assert.equal(delegateHandleId("run_1", "call_1"), handle, "stable for the same run and call");
    assert.notEqual(delegateHandleId("run_2", "call_1"), handle, "a call id reused by another run is another child");
    assert.equal(definitionOfChildKey(rosterChildKey("cma_sesn_x_a0", handle)), "cma_sesn_x_a0");
    assert.equal(definitionOfChildKey("cma_sesn_x__sub_c1234"), null, "a native child key names no roster entry");
  });

  it("stores the multiagent block with the vendor's defaults and pinned versions, and refuses what camelRun cannot run", async () => {
    const worker1 = await client.beta.agents.create({ name: "Researcher", description: "Reads and reports.", model: "mock/echo", system: "Answer the question." });
    const lead = await client.beta.agents.create({
      name: "Lead",
      model: "mock/default",
      multiagent: {
        type: "multiagent_20261001",
        subagents: { type: "enabled", predefined_agents: [worker1.id, { type: "self" }], inline_agents: { type: "disabled" } },
        workflows: { type: "disabled" },
      },
    } as never);
    assert.deepEqual(lead.multiagent, {
      advisor: DISABLED,
      subagents: { inline_agents: DISABLED, predefined_agents: [{ id: worker1.id, type: "agent", version: 1 }, { type: "self" }], type: "enabled" },
      type: "multiagent_20261001",
      workflows: DISABLED,
    });
    assert.deepEqual((await client.beta.agents.retrieve(lead.id)).multiagent, lead.multiagent);

    // An update merges member by member: inline agents on, the roster and workflows kept.
    const updated = await client.beta.agents.update(lead.id, {
      version: lead.version,
      multiagent: { type: "multiagent_20261001", subagents: { type: "enabled", inline_agents: { type: "enabled" } } },
    } as never);
    assert.equal(updated.version, 2);
    assert.deepEqual(updated.multiagent, {
      advisor: DISABLED,
      subagents: { inline_agents: { type: "enabled" }, predefined_agents: [{ id: worker1.id, type: "agent", version: 1 }, { type: "self" }], type: "enabled" },
      type: "multiagent_20261001",
      workflows: DISABLED,
    });

    // The older coordinator type.
    const coord = await client.beta.agents.create({ name: "Coord", model: "mock/default", multiagent: { type: "coordinator", agents: [{ type: "agent", id: worker1.id }] } } as never);
    assert.deepEqual(coord.multiagent, { agents: [{ id: worker1.id, type: "agent", version: 1 }], type: "coordinator" });

    const refused = async (multiagent: unknown, re: RegExp, extra: Record<string, unknown> = {}) => {
      await assert.rejects(
        client.beta.agents.create({ name: "x", model: "mock/default", multiagent, ...extra } as never),
        (err: unknown) => err instanceof Anthropic.BadRequestError && re.test(err.message),
        String(re),
      );
    };
    // Dynamic workflows are enabled by default on multiagent_20261001 (matching Managed Agents).
    const wfDefault = await client.beta.agents.create({
      name: "WfDefault",
      model: "mock/default",
      multiagent: { type: "multiagent_20261001", subagents: { type: "enabled", predefined_agents: [worker1.id] } },
    } as never);
    assert.deepEqual(wfDefault.multiagent, {
      advisor: DISABLED,
      subagents: { inline_agents: { type: "enabled" }, predefined_agents: [{ id: worker1.id, type: "agent", version: 1 }], type: "enabled" },
      type: "multiagent_20261001",
      workflows: { inline_agents: { type: "enabled" }, predefined_agents: [], type: "enabled" },
    });
    const wfPredefined = await client.beta.agents.create({
      name: "WfPredefined",
      model: "mock/default",
      multiagent: {
        type: "multiagent_20261001",
        subagents: DISABLED,
        workflows: { type: "enabled", inline_agents: DISABLED, predefined_agents: [worker1.id] },
      },
    } as never);
    assert.deepEqual(wfPredefined.multiagent, {
      advisor: DISABLED,
      subagents: DISABLED,
      type: "multiagent_20261001",
      workflows: { inline_agents: DISABLED, predefined_agents: [{ id: worker1.id, type: "agent", version: 1 }], type: "enabled" },
    });
    await refused({ type: "multiagent_20261001", workflows: { type: "enabled", inline_agents: DISABLED } }, /multiagent\.workflows: with inline_agents disabled, list at least one agent/);
    await refused({ type: "multiagent_20261001", workflows: DISABLED, advisor: { type: "enabled", model: "claude-opus-5-5" } }, /Not supported.*multiagent\.advisor/);
    await refused({ type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", inline_agents: DISABLED } }, /with inline_agents disabled, list at least one agent/);
    await refused({ type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", predefined_agents: [{ type: "self" }, { type: "self" }] } }, /at most one \{type: \\?"self\\?"\} entry/);
    await refused({ type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", predefined_agents: ["agent_missing"] } }, /agent 'agent_missing' not found/);
    // One level of delegation: a coordinator cannot be rostered.
    await refused({ type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", predefined_agents: [lead.id] } }, /has its own multiagent configuration; only one level of delegation/);
    await refused({ type: "coordinator", agents: [] }, /multiagent\.agents: list 1 to 20 agents/);
    // A member whose tools would need the session's client mid-thread.
    const withCustom = await client.beta.agents.create({
      name: "Custom",
      model: "mock/echo",
      tools: [{ type: "custom", name: "lookup", description: "Look up", input_schema: { type: "object", properties: {} } }],
    });
    await refused({ type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", predefined_agents: [withCustom.id] } }, /Not supported.*custom tool 'lookup'/);
    const asking = await client.beta.agents.create({
      name: "Asking",
      model: "mock/echo",
      tools: [{ type: "agent_toolset_20260401", configs: [{ name: "bash", enabled: true, permission_policy: { type: "always_ask" } }] }],
    });
    await refused({ type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", predefined_agents: [asking.id] } }, /Not supported.*always_ask on 'bash'/);
    // The coordinator's own copies run its tools.
    await refused(
      { type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", predefined_agents: [{ type: "self" }] } },
      /the coordinator has always_ask on 'bash'/,
      { tools: [{ type: "agent_toolset_20260401", configs: [{ name: "bash", enabled: true, permission_policy: { type: "always_ask" } }] }] },
    );
    // Names are unique across the roster (a self entry is listed under the coordinator's name).
    const sameName = await client.beta.agents.create({ name: "x", model: "mock/echo" });
    await refused({ type: "multiagent_20261001", workflows: DISABLED, subagents: { type: "enabled", predefined_agents: [sameName.id, { type: "self" }] } }, /agent names must be unique/);
  });

  it("a session delegates to its roster: thread events on the primary stream, the child thread and its events", async () => {
    const researcher = await client.beta.agents.create({ name: "Researcher", description: "Reads and reports.", model: "mock/echo", system: "Answer the question." });
    const lead = await client.beta.agents.create({
      name: "Lead",
      model: "mock/default",
      system: "Plan, delegate, combine.",
      multiagent: {
        type: "multiagent_20261001",
        subagents: { type: "enabled", predefined_agents: [researcher.id], inline_agents: DISABLED },
        workflows: DISABLED,
      },
    } as never);
    const env = await client.beta.environments.create({ name: "ma", config: { type: "cloud" } });
    const session = await client.beta.sessions.create({ agent: lead.id, environment_id: env.id });
    const key = (session as unknown as { camelrun_agent_key: string }).camelrun_agent_key;
    // The session's agent shows each rostered agent's snapshot.
    const sub = (session.agent.multiagent as unknown as { subagents: { predefined_agents: Array<Record<string, unknown>> } }).subagents;
    assert.equal(sub.predefined_agents.length, 1);
    assert.equal(sub.predefined_agents[0]!.id, researcher.id);
    assert.equal(sub.predefined_agents[0]!.name, "Researcher");
    assert.equal(sub.predefined_agents[0]!.version, 1);

    // The coordinator's camelRun agent: the delegate builtin, restricted to the roster, told whom it can delegate to.
    const slug = `${key}_a0`;
    const camel = await v2<{ builtins: string[]; builtinTools?: string[]; delegateRoster: unknown; instructions: string }>("GET", `/v2/agents/${encodeURIComponent(key)}`);
    assert.ok(camel.body.builtins.includes("delegate"));
    for (const t of ["delegate", "spawn_agent", "send_message", "wait_agent"]) assert.ok(camel.body.builtinTools?.includes(t), t);
    assert.deepEqual(camel.body.delegateRoster, { definitions: [slug], inline: null });
    assert.match(camel.body.instructions, /^Plan, delegate, combine\.\n\n/);
    assert.ok(camel.body.instructions.includes(`- \`${slug}\`: Researcher — Reads and reports.`), camel.body.instructions);
    const def = await v2<{ config: { model: string; instructions: string; builtins?: string[] } }>("GET", `/v2/definitions/${encodeURIComponent(slug)}`);
    assert.equal(def.status, 200);
    assert.equal(def.body.config.model, "mock/echo");
    assert.equal(def.body.config.instructions, "Answer the question.");

    const stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: `Go [CALL:delegate {"definition":"${slug}","prompt":"uppercase red"}]` }] }],
    });
    const streamed: Ev[] = [];
    const timer = setTimeout(() => stream.controller.abort(), 30_000);
    try {
      for await (const ev of stream as AsyncIterable<Ev>) {
        streamed.push(ev);
        if (ev.type === "session.status_idle") break;
      }
    } finally {
      clearTimeout(timer);
    }
    assert.equal(streamed.at(-1)?.type, "session.status_idle", JSON.stringify(streamed.map((e) => e.type)));

    // No delegate tool use: the delegation is the thread events, in Anthropic's order.
    assert.ok(!streamed.some((e) => e.type === "agent.tool_use" || e.type === "agent.tool_result"), JSON.stringify(streamed.map((e) => e.type)));
    const ma = streamed.filter((e) => e.type.startsWith("session.thread_") || e.type.startsWith("agent.thread_"));
    const primary = `sthr_${session.id.replace(/^sesn_/, "")}`;
    const childEvents = ma.filter((e) => e.session_thread_id !== primary);
    assert.deepEqual(
      childEvents.map((e) => e.type),
      ["session.thread_created", "agent.thread_message_sent", "session.thread_status_running", "agent.thread_message_received", "session.thread_status_idle"],
      JSON.stringify(ma),
    );
    const [created, sent, running, received, idle] = childEvents as [Ev, Ev, Ev, Ev, Ev];
    const tid = created.session_thread_id as string;
    assert.match(tid, /^sthr_[0-9a-f]{16}$/);
    assert.deepEqual(Object.keys(created).sort(), ["agent_name", "id", "processed_at", "session_thread_id", "type", "workflow_run_id"]);
    assert.equal(created.agent_name, "Researcher");
    assert.equal(created.workflow_run_id, null);
    assert.deepEqual(Object.keys(sent).sort(), ["content", "id", "processed_at", "to_agent_name", "to_session_thread_id", "type"]);
    assert.equal(sent.to_session_thread_id, tid);
    assert.equal(sent.to_agent_name, "Researcher");
    assert.deepEqual(sent.content, [{ type: "text", text: "uppercase red" }]);
    assert.equal(running.session_thread_id, tid);
    assert.equal(running.agent_name, "Researcher");
    assert.deepEqual(Object.keys(received).sort(), ["content", "from_agent_name", "from_session_thread_id", "id", "processed_at", "type"]);
    assert.equal(received.from_session_thread_id, tid);
    assert.equal(received.from_agent_name, "Researcher");
    assert.match(JSON.stringify(received.content), /uppercase red/i);
    assert.equal(idle.session_thread_id, tid);
    assert.deepEqual(idle.stop_reason, { type: "end_turn" });
    assert.equal(idle.stop_details, null);

    // The event list is the stream.
    const listed: Ev[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id) as AsyncIterable<Ev>) listed.push(ev);
    const sentKeys = streamed.filter((e) => e.type !== "event_start" && e.type !== "event_delta" && e.type !== "ping").map((e) => `${e.type} ${String(e.id)}`);
    const listKeys = listed.map((e) => `${e.type} ${String(e.id)}`);
    const at = listKeys.indexOf(sentKeys[0]!);
    assert.deepEqual(listKeys.slice(at, at + sentKeys.length), sentKeys, "the stream is a contiguous run of the event list");

    // The threads: the primary and the child.
    const threads: Array<Record<string, unknown>> = [];
    const beforeList = Date.now();
    for await (const t of client.beta.sessions.threads.list(session.id) as AsyncIterable<Record<string, unknown>>) threads.push(t);
    assert.deepEqual(threads.map((t) => t.id), [primary, tid]);
    const child = threads[1]!;
    assert.equal(child.parent_thread_id, primary);
    assert.equal(child.session_id, session.id);
    assert.equal(child.status, "idle");
    assert.equal(child.type, "session_thread");
    assert.equal(child.workflow_run_id, null);
    assert.equal((child.agent as { id: string }).id, researcher.id);
    assert.equal((child.agent as { name: string }).name, "Researcher");
    // A live thread's duration_seconds is read-time dependent: equal otherwise, each duration bounded by the clock.
    const retrieved = (await client.beta.sessions.threads.retrieve(tid, { session_id: session.id })) as unknown as Record<string, unknown>;
    assertSameThreadReads([child, retrieved], beforeList, Date.now());

    // The child thread's own events: the coordinator's task received, the child's answer, the thread idle.
    const own: Ev[] = [];
    for await (const ev of client.beta.sessions.threads.events.list(tid, { session_id: session.id }) as AsyncIterable<Ev>) own.push(ev);
    assert.deepEqual(own.map((e) => e.type).filter((t) => !t.startsWith("span.")), [
      "session.thread_status_running", "agent.thread_message_received", "agent.message", "session.thread_status_idle",
    ], JSON.stringify(own));
    const task = own.find((e) => e.type === "agent.thread_message_received")!;
    assert.equal(task.from_session_thread_id, primary);
    assert.equal(task.from_agent_name, "Lead");
    assert.deepEqual(task.content, [{ type: "text", text: "uppercase red" }]);
    assert.ok(own.every((e) => !e.session_thread_id || e.session_thread_id === tid));
    await assert.rejects(client.beta.sessions.threads.retrieve("sthr_0000000000000000", { session_id: session.id }), Anthropic.NotFoundError);
    await assert.rejects(
      client.beta.sessions.threads.archive(primary, { session_id: session.id }),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /primary thread cannot be archived/.test(e.message),
    );

    // Archiving a child thread marks it terminated, freezes duration_seconds, emits session.thread_status_terminated,
    // is idempotent, and prevents follow-up send_message calls to that child.
    const archived = (await client.beta.sessions.threads.archive(tid, { session_id: session.id })) as unknown as Record<string, unknown>;
    assert.equal(archived.id, tid);
    assert.equal(archived.status, "terminated");
    assert.equal(typeof archived.archived_at, "string");
    const archivedAgain = (await client.beta.sessions.threads.archive(tid, { session_id: session.id })) as unknown as Record<string, unknown>;
    assert.equal(archivedAgain.archived_at, archived.archived_at);
    assert.equal(archivedAgain.status, "terminated");

    const terminatedOnly: Array<Record<string, unknown>> = [];
    for await (const t of client.beta.sessions.threads.list(session.id, { statuses: ["terminated"] }) as AsyncIterable<Record<string, unknown>>) terminatedOnly.push(t);
    assert.deepEqual(terminatedOnly.map((t) => t.id), [tid]);

    const ownAfterArchive: Ev[] = [];
    for await (const ev of client.beta.sessions.threads.events.list(tid, { session_id: session.id }) as AsyncIterable<Ev>) ownAfterArchive.push(ev);
    const termEvent = ownAfterArchive.find((e) => e.type === "session.thread_status_terminated");
    assert.ok(termEvent, `expected session.thread_status_terminated in child thread events: ${JSON.stringify(ownAfterArchive)}`);
    assert.equal(termEvent.session_thread_id, tid);
    assert.equal(termEvent.agent_name, "Researcher");

    const primaryAfterArchive: Ev[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id) as AsyncIterable<Ev>) primaryAfterArchive.push(ev);
    assert.ok(
      primaryAfterArchive.some((e) => e.type === "session.thread_status_terminated" && e.session_thread_id === tid),
      `expected session.thread_status_terminated in primary session events`,
    );

    // Follow-up send_message to the archived child is refused by the tool and does not wake the child.
    const handle = `sub_${tid.replace(/^sthr_/, "")}`;
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: `Follow up [CALL:send_message {"childId":"${handle}","prompt":"still there?"}]` }] }],
    });
    for (let i = 0; i < 100; i++) {
      if ((await client.beta.sessions.retrieve(session.id)).status === "idle") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const ownAfterSend: Ev[] = [];
    for await (const ev of client.beta.sessions.threads.events.list(tid, { session_id: session.id }) as AsyncIterable<Ev>) ownAfterSend.push(ev);
    assert.equal(ownAfterSend.length, ownAfterArchive.length, "send_message to an archived child thread must not start a new child run");

    // The coordinator cannot start an agent outside its roster.
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: `Again [CALL:delegate {"prompt":"anything"}]` }] }],
    });
    for (let i = 0; i < 100; i++) {
      if ((await client.beta.sessions.retrieve(session.id)).status === "idle") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const after: Array<Record<string, unknown>> = [];
    for await (const t of client.beta.sessions.threads.list(session.id) as AsyncIterable<Record<string, unknown>>) after.push(t);
    assert.equal(after.length, 2, "a delegate call without a listed definition started no thread");

    // Deleting the session removes its roster definitions.
    await client.beta.sessions.delete(session.id);
    assert.equal((await v2("GET", `/v2/definitions/${encodeURIComponent(slug)}`)).status, 404);
  });

  it("runs dynamic workflows (multiagent.workflows): emits workflow_run.* events, attaches workflow_run_id to threads, and cleans up definitions", async () => {
    const analyst = await client.beta.agents.create({
      name: "Analyst",
      description: "Analyzes a single item.",
      model: "mock/echo",
      system: "Return a concise analysis.",
    });
    const lead = await client.beta.agents.create({
      name: "WorkflowLead",
      model: "mock/default",
      multiagent: {
        type: "multiagent_20261001",
        subagents: DISABLED,
        workflows: { type: "enabled", inline_agents: DISABLED, predefined_agents: [analyst.id] },
      },
    } as never);
    const env = await client.beta.environments.create({ name: "wf-env", config: { type: "cloud" } });
    const session = await client.beta.sessions.create({ agent: lead.id, environment_id: env.id });
    const wfSlug = `cma_${session.id}_w0`;
    assert.equal((await v2("GET", `/v2/definitions/${encodeURIComponent(wfSlug)}`)).status, 200);

    const script = [
      `const items = ["alpha", "beta"];`,
      `return await wf.phase("analyze", async () => {`,
      `  return await wf.map(items, (x) => wf.run({ definition: "${wfSlug}" }, "analyze " + x), { concurrency: 2 });`,
      `});`,
    ].join("\n");
    const callArgs = JSON.stringify({
      name: "Analyze batch",
      description: "Run analyst over two items",
      phases: [{ id: "wrph_analyze", name: "analyze", description: "Parallel analysis" }],
      code: script,
    });
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: `Run workflow [CALL:run_workflow ${callArgs}]` }] }],
    });
    for (let i = 0; i < 120; i++) {
      if ((await client.beta.sessions.retrieve(session.id)).status === "idle") break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const events: Ev[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id) as AsyncIterable<Ev>) events.push(ev);
    const types = events.map((e) => e.type);
    assert.ok(types.includes("workflow_run.created"), `expected workflow_run.created in ${JSON.stringify(types)}`);
    assert.ok(types.includes("workflow_run.status_running"), `expected workflow_run.status_running in ${JSON.stringify(types)}`);
    assert.ok(types.includes("workflow_run.phase_started"), `expected workflow_run.phase_started in ${JSON.stringify(types)}`);
    assert.ok(types.includes("workflow_run.phase_ended"), `expected workflow_run.phase_ended in ${JSON.stringify(types)}`);
    assert.ok(types.includes("workflow_run.status_ended"), `expected workflow_run.status_ended in ${JSON.stringify(types)}`);

    const createdEv = events.find((e) => e.type === "workflow_run.created")!;
    assert.match(String(createdEv.workflow_run_id), /^wrun_/);
    assert.equal(createdEv.name, "Analyze batch");
    const phaseStarted = events.find((e) => e.type === "workflow_run.phase_started")!;
    const phaseEnded = events.find((e) => e.type === "workflow_run.phase_ended")!;
    assert.equal(phaseStarted.workflow_run_phase_id, "wrph_analyze");
    assert.equal(phaseStarted.phase_id, undefined, "CMA schema uses workflow_run_phase_id, not phase_id");
    assert.equal(phaseEnded.workflow_run_phase_id, "wrph_analyze");
    assert.equal(phaseEnded.phase_id, undefined);
    assert.equal(phaseEnded.phase_started_id, phaseStarted.id);
    const endedEv = events.find((e) => e.type === "workflow_run.status_ended")!;
    assert.deepEqual(endedEv.result, { type: "completed" });

    // Workflow child threads appear on GET /v1/sessions/:id/threads with workflow_run_id set.
    const threads: Array<Record<string, unknown>> = [];
    for await (const t of client.beta.sessions.threads.list(session.id) as AsyncIterable<Record<string, unknown>>) threads.push(t);
    const wfThreads = threads.filter((t) => t.workflow_run_id === createdEv.workflow_run_id);
    assert.equal(wfThreads.length, 2, `expected 2 workflow child threads, got ${JSON.stringify(threads)}`);

    // Deleting the session cleans up its workflow roster definition.
    await client.beta.sessions.delete(session.id);
    assert.equal((await v2("GET", `/v2/definitions/${encodeURIComponent(wfSlug)}`)).status, 404);
  });

  it("CMA dynamic workflows: non-null default name, session budget pause/resume (status_idle without stop_reason), and workflow_run_open guard", async () => {
    const worker = await client.beta.agents.create({
      name: "BudgetWorker",
      description: "Runs a single step.",
      model: "mock/echo",
    });
    const lead = await client.beta.agents.create({
      name: "BudgetWorkflowLead",
      model: "mock/default",
      multiagent: {
        type: "multiagent_20261001",
        subagents: DISABLED,
        workflows: { type: "enabled", inline_agents: DISABLED, predefined_agents: [worker.id] },
      },
    } as never);
    const env = await client.beta.environments.create({ name: "wf-budget-env", config: { type: "cloud" } });
    // Create session with tight budget ($0.01 = "1" cent)
    const session = await client.beta.sessions.create({
      agent: lead.id,
      environment_id: env.id,
      budget: { max_list_cost: { amount: "1", currency: "USD" } },
    } as never);
    const wfSlug = `cma_${session.id}_w0`;

    // Start background workflow WITHOUT explicit name (must emit non-null name) that exceeds $0.01 after step 1
    const script = [
      `const a = await wf.run({ definition: "${wfSlug}" }, "[COST:0.012] step-1");`,
      `const b = await wf.run({ definition: "${wfSlug}" }, "[COST:0.001] step-2");`,
      `return [a.text, b.text];`,
    ].join("\n");
    const callArgs = JSON.stringify({ wait: false, code: script });
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: `Launch [CALL:run_workflow ${callArgs}]` }] }],
    });

    // Wait for workflow_run.status_idle event
    let idleEv: Ev | undefined;
    let createdEv: Ev | undefined;
    for (let i = 0; i < 100; i++) {
      const evs: Ev[] = [];
      for await (const ev of client.beta.sessions.events.list(session.id) as AsyncIterable<Ev>) evs.push(ev);
      createdEv = evs.find((e) => e.type === "workflow_run.created");
      idleEv = evs.find((e) => e.type === "workflow_run.status_idle");
      if (idleEv) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(createdEv, "expected workflow_run.created");
    assert.equal(typeof createdEv!.name, "string", "workflow_run.created.name must be a non-null string");
    assert.ok(String(createdEv!.name).length > 0);
    assert.ok(idleEv, "expected workflow_run.status_idle when session budget reached");
    assert.equal(idleEv!.stop_reason, undefined, "CMA workflow_run.status_idle must not include stop_reason");

    // While workflow is open (idle), updating session agent must be refused with workflow_run_open
    const updateRes = await fetch(`${workerUrl}/anthropic/v1/sessions/${session.id}`, {
      method: "POST",
      headers: {
        "x-api-key": tenantKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: { tools: [] } }),
    });
    assert.equal(updateRes.status, 400);
    const updateBody = (await updateRes.json()) as { error?: { error_code?: string } };
    assert.equal(updateBody.error?.error_code, "workflow_run_open");

    // Raising session budget resumes the idle workflow to completion
    const raiseRes = await fetch(`${workerUrl}/anthropic/v1/sessions/${session.id}`, {
      method: "POST",
      headers: {
        "x-api-key": tenantKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ budget: { max_list_cost: { amount: "10", currency: "USD" } } }),
    });
    assert.equal(raiseRes.status, 200);

    let endedEv: Ev | undefined;
    for (let i = 0; i < 100; i++) {
      const evs: Ev[] = [];
      for await (const ev of client.beta.sessions.events.list(session.id) as AsyncIterable<Ev>) evs.push(ev);
      endedEv = evs.find((e) => e.type === "workflow_run.status_ended");
      if (endedEv) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(endedEv, "expected paused CMA workflow to complete after session budget raise");
    assert.deepEqual(endedEv!.result, { type: "completed" });

    await client.beta.sessions.delete(session.id);
  });

  it("a session in an environment with packages is refused rather than run without them in its threads", async () => {
    const w = await client.beta.agents.create({ name: "W", model: "mock/echo" });
    const lead = await client.beta.agents.create({
      name: "L",
      model: "mock/default",
      multiagent: { type: "multiagent_20261001", subagents: { type: "enabled", predefined_agents: [w.id] }, workflows: DISABLED },
    } as never);
    const env = await client.beta.environments.create({ name: "pkgs", config: { type: "cloud", packages: { type: "packages", pip: ["requests"] } } } as never).catch(() => null);
    if (!env) return; // environments with packages need the Containers backend this test worker does not have
    await assert.rejects(
      client.beta.sessions.create({ agent: lead.id, environment_id: env.id }),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /environment with packages/.test(e.message),
    );
  });
});
