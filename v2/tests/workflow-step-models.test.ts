/**
 * Per-step workflow models:
 * - Static model literal extraction + `dynamic_model` warnings in `lintWorkflowCode`
 * - `nearestValidModelIds` suggestions
 * - Step-cache determinism across model changes for both `wf.agent` and `wf.run`
 * - E2E in workerd: `POST /v2/workflows/validate` (unknown/available/dynamic/`claude-*`),
 *   runtime rejection before spending, `workflowRoster` refusal, fan-out on model A + synthesis on model B
 *   (`perModel` accounting, events carrying `model`, replay cache hit, single shared budget pause/resume).
 */
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { McpClient } from "@earendil-works/pi-mcp";
import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { CamelRun } from "../sdk/src/index.ts";
import { startAgentWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";
import { executeAgentWorkflow, type WorkflowHostCallbacks } from "../worker/src/workflows.ts";
import { lintWorkflowCode, compileWorkflowCode, wfMethodFixHint } from "../worker/src/lib/workflow-validate.ts";
import { checkWorkflowModel, nearestValidModelIds, type WorkflowModelLookupContext } from "../worker/src/lib/workflow-models.ts";
import { WORKFLOW_HOST_INSTRUCTIONS } from "../worker/src/lib/workflow-host.ts";
import { calculateAgentTimeCostUsd } from "../worker/src/pi/models.ts";
import { resetOpenRouterPriceCache, seedOpenRouterPrices } from "../worker/src/pi/openrouter-prices.ts";
import type { V2ModelView } from "../worker/src/models.ts";
import { EGRESS_DEADLINES } from "../worker/src/lib/egress.ts";
import { createCamelRunMcpExtension } from "../worker/src/pi/extensions.ts";
import type { AgentConfig, DeclaredModelSpec, Env } from "../worker/src/types.ts";

// ---------------------------------------------------------------------------
// 1. Unit tests (in-process)
// ---------------------------------------------------------------------------

function inProcessRemote(): CodemodeRemote {
  return {
    async execute(request, exchange) {
      let nextCallId = 1;
      const callGlobal = (name: string, spread: boolean) => async (...args: unknown[]) => {
        const id = nextCallId++;
        const rawArgs = spread ? JSON.stringify(args) : args.length ? JSON.stringify(args[0]) : undefined;
        const reply = await exchange([{ type: "call", id, target: "global", name, args: rawArgs }]);
        if (!reply || reply.type !== "result") throw new Error("Remote sandbox stopped");
        if (!reply.ok) throw new Error(reply.payload ?? "Host call failed");
        return reply.payload === undefined ? undefined : JSON.parse(reply.payload);
      };
      const names = request.data.globals.map((g) => g.name);
      const vals = request.data.globals.map((g) => callGlobal(g.name, g.spread));
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
          ...args: string[]
        ) => (...vals: unknown[]) => Promise<unknown>;
        const value = await new AsyncFunction(...names, request.data.code)(...vals);
        await exchange([{ type: "done", ok: true, value: value === undefined ? undefined : JSON.stringify(value), writes: "[]" }]);
      } catch (err) {
        await exchange([{
          type: "done",
          ok: false,
          error: JSON.stringify({ name: err instanceof Error ? err.name : "Error", message: err instanceof Error ? err.message : String(err) }),
        }]);
      }
    },
  };
}

describe("workflow step models: unit", () => {
  it("extracts literal models across wf.run/wf.agent/targets and warns on dynamic models without false positives", () => {
    const code = [
      `// ignored: wf.run({ config: { model: "comment/ignored" } }, "x")`,
      `const decoy = "wf.agent('x', { model: 'string/ignored' })";`,
      `const car = { make: "Toyota", model: "Camry" };`,
      `const worker = { config: { model: "azure/gpt-6-luna", builtins: [] } };`,
      `const defTarget = { definition: "classifier", model: 'openai/gpt-5' };`,
      `await wf.run(worker, "one");`,
      `await wf.run(defTarget, "two");`,
      `await wf.run({ config: { model: \`openrouter/meta/muse-ember\` } }, "three");`,
      `await wf.run("existing", "four", { model: "openai/gpt-5-mini" });`,
      `await wf.agent("synth", { model: "azure/gpt-6.2-sol" });`,
      `await wf.parallel([{ prompt: "p1", model: "openai/gpt-5" }]);`,
      `const dyn = "mock/fast";`,
      `await wf.run({ config: { model: dyn } }, "dyn1");`,
      `await wf.agent("dyn2", { model: \`mock/\${dyn}\` });`,
      `const model = "mock/echo";`,
      `await wf.agent("dyn3", { model });`,
      `await wf.agent("ok-null", { model: undefined });`,
    ].join("\n");

    const lint = lintWorkflowCode(code);
    assert.deepEqual(lint.models, [
      { model: "azure/gpt-6-luna", line: 4 },
      { model: "openai/gpt-5", line: 5 },
      { model: "openrouter/meta/muse-ember", line: 8 },
      { model: "openai/gpt-5-mini", line: 9 },
      { model: "azure/gpt-6.2-sol", line: 10 },
      { model: "openai/gpt-5", line: 11 },
    ]);
    const dynWarnings = lint.warnings.filter((w) => w.code === "dynamic_model");
    assert.deepEqual(dynWarnings.map((w) => w.line), [13, 14, 16]);
  });

  it("suggests nearest valid model ids and prioritizes retired model replacements", () => {
    const catalog = [
      { id: "azure/gpt-6-luna", provider: "azure", modelId: "gpt-6-luna", available: true },
      { id: "azure/gpt-6.2-sol", provider: "azure", modelId: "gpt-6.2-sol", available: true },
      { id: "openai/gpt-5", provider: "openai", modelId: "gpt-5", available: true },
      { id: "openai/gpt-5-mini", provider: "openai", modelId: "gpt-5-mini", available: true },
      { id: "openrouter/auto", provider: "openrouter", modelId: "auto", available: true },
      { id: "anthropic/claude-sonnet-5-5", provider: "anthropic", modelId: "claude-sonnet-5-5", available: false },
    ];
    assert.equal(nearestValidModelIds("azure/gpt-6-lun", catalog)[0], "azure/gpt-6-luna");
    assert.ok(nearestValidModelIds("openai/gpt-5-trbo", catalog).slice(0, 2).every((id) => id.startsWith("openai/gpt-5")));
    assert.equal(nearestValidModelIds("anthropic/claude-sonnet-4-5", catalog, "openai/gpt-5")[0], "openai/gpt-5");
    assert.ok(!nearestValidModelIds("azure/gpt-6-lun", catalog).includes("anthropic/claude-sonnet-5-5"));
  });

  it("includes model in step_cache keys for wf.agent and wf.run (same model hits cache, changed model runs new step)", async () => {
    const cache = new Map<string, unknown>();
    const agentCalls: Array<{ stepKey: string; model?: unknown }> = [];
    const runCalls: Array<{ stepKey: string; target: unknown; opts?: unknown }> = [];
    const callbacks: WorkflowHostCallbacks = {
      getCachedStep: (s, k) => cache.get(`${s}|${k}`),
      putCachedStep: (s, k, v) => void cache.set(`${s}|${k}`, v),
      deleteCachedStep: (s, k) => void cache.delete(`${s}|${k}`),
      runAgentStep: async (prompt, opts, meta) => {
        agentCalls.push({ stepKey: meta!.stepKey, model: opts?.model });
        return { text: `agent:${opts?.model}:${prompt}` };
      },
      runBashStep: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runCommitStep: async () => ({ ref: "r" }),
      runToolStep: async () => ({}),
      runOtherAgentStep: async (req) => {
        runCalls.push({ stepKey: req.stepKey, target: req.target, opts: req.opts });
        return { text: `run:${req.prompt}` };
      },
    };

    const runCode = (code: string) =>
      executeAgentWorkflow("wf_det", "wf:det-models", code, callbacks, { remote: inProcessRemote, timeoutMs: 20_000 });

    const codeFast = `
      const r = await wf.run({ config: { model: "mock/fast" } }, "same");
      const a = await wf.agent("same", { model: "mock/fast" });
      return { r: r.text, a: a.text };
    `;
    const first = await runCode(codeFast);
    assert.equal(first.status, "completed", JSON.stringify(first.error));
    assert.equal(first.stepsExecuted, 2);
    assert.equal(first.cachedSteps, 0);
    assert.equal(agentCalls.length, 1);
    assert.equal(runCalls.length, 1);

    // Replay with exact same models: 2 cache hits, 0 executions.
    const replay = await runCode(codeFast);
    assert.equal(replay.status, "completed");
    assert.equal(replay.stepsExecuted, 0);
    assert.equal(replay.cachedSteps, 2);
    assert.equal(agentCalls.length, 1);
    assert.equal(runCalls.length, 1);

    // Changed model on wf.run opts & wf.agent: distinct cache keys -> misses and executes new steps.
    const codeStrong = `
      const r = await wf.run({ config: { model: "mock/strong" } }, "same");
      const a = await wf.agent("same", { model: "mock/strong" });
      return { r: r.text, a: a.text };
    `;
    const changed = await runCode(codeStrong);
    assert.equal(changed.status, "completed");
    assert.equal(changed.stepsExecuted, 2);
    assert.equal(changed.cachedSteps, 0);
    assert.equal(agentCalls.length, 2);
    assert.equal(runCalls.length, 2);
    assert.notEqual(agentCalls[0]!.stepKey, agentCalls[1]!.stepKey);
    assert.notEqual(runCalls[0]!.stepKey, runCalls[1]!.stepKey);

    // Also verify opts.model on wf.run affects the cache key.
    const optsA = await runCode(`return (await wf.run("worker", "p", { model: "mock/fast" })).text;`);
    const optsB = await runCode(`return (await wf.run("worker", "p", { model: "mock/strong" })).text;`);
    assert.equal(optsA.stepsExecuted, 1);
    assert.equal(optsB.stepsExecuted, 1);
    assert.notEqual(runCalls[2]!.stepKey, runCalls[3]!.stepKey);
  });

  it("camelrun.* and wf.* share one object, produce identical step_cache keys, and replay across aliases", async () => {
    const mkCallbacks = () => {
      const cache = new Map<string, unknown>();
      const keys: string[] = [];
      const callbacks: WorkflowHostCallbacks = {
        getCachedStep: (s, k) => cache.get(`${s}|${k}`),
        putCachedStep: (s, k, v) => void cache.set(`${s}|${k}`, v),
        deleteCachedStep: (s, k) => void cache.delete(`${s}|${k}`),
        runAgentStep: async (prompt, opts, meta) => {
          keys.push(meta!.stepKey);
          return { text: `a:${opts?.model ?? "default"}:${prompt}` };
        },
        runBashStep: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        runCommitStep: async () => ({ ref: "r" }),
        runToolStep: async (name, args, _sig, meta) => {
          keys.push(meta!.stepKey);
          return { tool: name, args };
        },
        runOtherAgentStep: async (req) => {
          keys.push(req.stepKey);
          return { text: `r:${req.prompt}` };
        },
      };
      return { cache, keys, callbacks };
    };

    const wfScript = `
      const n = await wf.step("s", () => 7);
      const mapped = await wf.map(["x", "y"], (item, i, itemWf) => itemWf.run({ config: { model: "mock/fast" } }, item), { concurrency: 2 });
      const ag = await wf.agent("synth-" + n, { model: "mock/strong" });
      return { same: camelrun === wf, mapped: mapped.map((r) => r.text), ag: ag.text };
    `;
    const camelrunScript = `
      const n = await camelrun.step("s", () => 7);
      const mapped = await camelrun.map(["x", "y"], (item, i, itemWf) => itemWf.run({ config: { model: "mock/fast" } }, item), { concurrency: 2 });
      const ag = await camelrun.agent("synth-" + n, { model: "mock/strong" });
      return { same: camelrun === wf, mapped: mapped.map((r) => r.text), ag: ag.text };
    `;

    // Direction 1: start with wf.*, replay with camelrun.* -> 0 executed, 4 cached, identical result.
    const h1 = mkCallbacks();
    const run1 = await executeAgentWorkflow("wf_a1", "wf:alias-1", wfScript, h1.callbacks, { remote: inProcessRemote, timeoutMs: 20_000 });
    assert.equal(run1.status, "completed", JSON.stringify(run1.error));
    assert.equal(run1.stepsExecuted, 4);
    assert.equal((run1.result as { same: boolean }).same, true);
    const replay1 = await executeAgentWorkflow("wf_a1b", "wf:alias-1", camelrunScript, h1.callbacks, { remote: inProcessRemote, timeoutMs: 20_000 });
    assert.equal(replay1.status, "completed", JSON.stringify(replay1.error));
    assert.equal(replay1.stepsExecuted, 0);
    assert.equal(replay1.cachedSteps, 4);
    assert.deepEqual(replay1.result, run1.result);

    // Direction 2: start with camelrun.*, replay with wf.* -> identical keys & 0 re-executions.
    const h2 = mkCallbacks();
    const run2 = await executeAgentWorkflow("wf_a2", "wf:alias-2", camelrunScript, h2.callbacks, { remote: inProcessRemote, timeoutMs: 20_000 });
    assert.equal(run2.status, "completed", JSON.stringify(run2.error));
    assert.deepEqual([...h2.keys].sort(), [...h1.keys].sort());
    assert.deepEqual(run2.result, run1.result);
    const replay2 = await executeAgentWorkflow("wf_a2b", "wf:alias-2", wfScript, h2.callbacks, { remote: inProcessRemote, timeoutMs: 20_000 });
    assert.equal(replay2.stepsExecuted, 0);
    assert.equal(replay2.cachedSteps, 4);

    // Mixed wf.* and camelrun.* in one script + error hints/guards.
    const mixed = await executeAgentWorkflow(
      "wf_mix",
      "wf:mix",
      `const a = await wf.tool("ping", { ok: true }); const b = await camelrun.agent("hi", { model: "mock/fast" }); return { a, b: b.text };`,
      h2.callbacks,
      { remote: inProcessRemote, timeoutMs: 20_000 },
    );
    assert.equal(mixed.status, "completed", JSON.stringify(mixed.error));
    assert.deepEqual(mixed.result, { a: { tool: "ping", args: { ok: true } }, b: "a:mock/fast:hi" });

    const badMethod = await executeAgentWorkflow("wf_bad", "wf:bad", `return await camelrun.askHuman("?");`, h2.callbacks, { remote: inProcessRemote, timeoutMs: 20_000 });
    assert.equal(badMethod.status, "failed");
    assert.match(badMethod.error!.message, /wf\/camelrun\.askHuman is not a workflow method/);
    assert.match(badMethod.error!.message, /camelrun\.\* is also accepted/);

    const ambig = await executeAgentWorkflow(
      "wf_amb",
      "wf:amb",
      `return await camelrun.map([1, 2], async (n, i, itemWf) => { await itemWf.sleep(0); return await camelrun.agent("x" + n); }, { concurrency: 2 });`,
      h2.callbacks,
      { remote: inProcessRemote, timeoutMs: 20_000 },
    );
    assert.equal(ambig.status, "failed");
    assert.match(ambig.error!.message, /outer wf after an await inside wf\.map\/wf\.parallel is ambiguous/);
  });

  it("lintWorkflowCode validates camelrun.* identically to wf.* (unknown methods, models, dynamic warn, call sites)", () => {
    const code = [
      `const items = await camelrun.step("items", () => [1, 2]);`,
      `const t = Date.now();`,
      `await camelrun.totallyUnknown("bad");`,
      `await camelrun.rn("a", "x");`,
      `const r = await camelrun.map(items, (n, i, itemWf) => itemWf.run({ config: { model: "azure/gpt-6-luna" } }, "x" + n));`,
      `await camelrun.run({ definition: "cls", model: "openai/gpt-5-mini" }, "y");`,
      `const dyn = "mock/fast";`,
      `await camelrun.agent("synth", { model: "openai/gpt-5" });`,
      `await camelrun.agent("dyn", { model: dyn });`,
    ].join("\n");

    const lint = lintWorkflowCode(code);
    const unknowns = lint.errors.filter((e) => e.code === "unknown_wf_method");
    assert.deepEqual(unknowns.map((e) => e.line), [3, 4]);
    assert.match(unknowns[0]!.message, /^camelrun\.totallyUnknown is not a workflow method/);
    assert.match(unknowns[0]!.fixHint, /use one of camelrun\.run.*wf\.\* is also accepted/);
    assert.equal(unknowns[1]!.fixHint, "did you mean camelrun.run?");
    assert.equal(wfMethodFixHint("unknownX", "camelrun").startsWith("use one of camelrun.run"), true);

    assert.equal(lint.wfRunCallSites, 2);
    assert.deepEqual(lint.definitions, ["cls"]);
    assert.deepEqual(lint.methods, ["agent", "map", "run", "step"]);
    assert.deepEqual(lint.models, [
      { model: "azure/gpt-6-luna", line: 5 },
      { model: "openai/gpt-5-mini", line: 6 },
      { model: "openai/gpt-5", line: 8 },
    ]);
    assert.deepEqual(lint.warnings.map((w) => [w.code, w.line]), [
      ["dynamic_model", 9],
    ]);
  });

  it("passes requestTimeoutMs: EGRESS_DEADLINES.mcpCallMs (300 s) to pi-mcp McpClient on tool calls", async (t) => {
    assert.equal(EGRESS_DEADLINES.mcpCallMs, 300_000);
    const seenTimeouts: Array<number | undefined> = [];
    const origCallTool = McpClient.prototype.callTool;
    McpClient.prototype.callTool = async function (this: McpClient, ...args) {
      seenTimeouts.push(this.options.requestTimeoutMs);
      return origCallTool.apply(this, args);
    };
    t.after(() => {
      McpClient.prototype.callTool = origCallTool;
    });

    const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (!body) return new Response(null, { status: 202 });
      const msg = JSON.parse(body) as { id?: number; method: string };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }] }
            : { content: [{ type: "text", text: "ok" }] };
      return Response.json({ jsonrpc: "2.0", id: msg.id, result });
    };

    const agent = {
      id: "agt_mcp_timeout",
      tenantId: "tnt_mcp_timeout",
      key: "mcp-timeout",
      model: "mock/default",
      instructions: "t",
      builtins: [],
      tools: [],
      mcpServers: [{ name: "srv", url: "https://mcp.example.com/mcp" }],
      queue: { mode: "each", windowMs: 0 },
      repoId: null,
      lineage: null,
      branch: "refs/heads/main",
      spendLimitUsd: 1,
      idleTtlSeconds: 300,
      dreaming: { enabled: false, idleSeconds: 3600 },
      createdAt: 1,
      updatedAt: 1,
    } as AgentConfig;

    const ext = await createCamelRunMcpExtension({ env: {} as Env, agent, fetch: fakeFetch });
    const tool = ext.tools?.find((x) => x.name === "srv__echo");
    assert.ok(tool, "expected discovered srv__echo tool");
    const out = await tool.execute({}, {} as never, { abortSignal: new AbortController().signal } as never);
    assert.deepEqual(seenTimeouts, [300_000]);
    assert.match(JSON.stringify(out), /ok/);
  });

  it("checkWorkflowModel matches run-path resolution (:nitro/:floor/:online/:exacto, openai-codex/*, openai-responses/*, case, live OpenRouter, custom declared)", async (t) => {
    t.after(() => resetOpenRouterPriceCache());
    seedOpenRouterPrices(
      {
        "openai/gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25, contextWindow: 400_000, maxTokens: 128_000, reasoning: true, inputModalities: ["text", "image"] },
        "acme/live-fast": { input: 0.2, output: 0.8, cacheRead: 0.2, cacheWrite: 0.2, contextWindow: 128_000, maxTokens: 16_384, reasoning: false, inputModalities: ["text"] },
      },
      Date.now(),
      {
        "deepseek/deepseek-v4.1-flash-1214": "priced",
        "openai/gpt-5": "priced",
        "acme/live-fast": "priced",
      },
    );

    const baseModels: V2ModelView[] = [
      { id: "azure/gpt-6-luna", provider: "azure", modelId: "gpt-6-luna", reasoning: true, contextWindow: 272_000, maxTokens: 128_000, input: ["text", "image"], cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, available: true },
      { id: "openai/gpt-5.2", provider: "openai", modelId: "gpt-5.2", reasoning: true, contextWindow: 400_000, maxTokens: 128_000, input: ["text", "image"], cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 }, available: true },
      { id: "openrouter/openai/gpt-5", provider: "openrouter", modelId: "openai/gpt-5", reasoning: true, contextWindow: 400_000, maxTokens: 128_000, input: ["text", "image"], cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 }, available: true },
      { id: "openai-codex/gpt-6-luna", provider: "openai-codex", modelId: "gpt-6-luna", reasoning: true, contextWindow: 272_000, maxTokens: 128_000, input: ["text", "image"], cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, available: false, unavailableReason: "no_tenant_key" },
    ];

    const mkCtx = (providersByScope: Record<string, Array<{ provider: string; models?: Record<string, DeclaredModelSpec> }>>): WorkflowModelLookupContext => {
      const env = {
        DEFAULT_MODEL: "azure/gpt-6-luna",
        OPENAI_API_KEY: "test-openai",
        AZURE_OPENAI_LUNA_API_KEY: "test-luna",
        AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.invalid",
        OPENROUTER_API_KEY: "test-openrouter",
      } as unknown as Env;
      return {
        env,
        getDefaultModel: async () => "azure/gpt-6-luna",
        isMockAllowed: async () => true,
        getTenantProviders: async (scope) => providersByScope[scope?.trim() || ""] ?? [],
        getModels: async (scope) => {
          const k = scope?.trim() || "";
          const providers = providersByScope[k] ?? [];
          const hasCodex = providers.some((p) => p.provider.toLowerCase() === "openai-codex");
          const hasOr = providers.some((p) => p.provider.toLowerCase() === "openrouter");
          const hasOpenAi = providers.some((p) => p.provider.toLowerCase() === "openai");
          return baseModels.map((m) => {
            if (k && m.provider !== "openai-codex") {
              const okScoped = (m.provider === "openrouter" && hasOr) || (m.provider === "openai" && hasOpenAi);
              return okScoped ? { ...m, available: true, unavailableReason: undefined } : { ...m, available: false, unavailableReason: "scope_excludes_platform" as const };
            }
            if (m.provider === "openai-codex") {
              return hasCodex ? { ...m, available: true, unavailableReason: undefined } : m;
            }
            return m;
          });
        },
      };
    };

    const platformCtx = mkCtx({});
    assert.deepEqual(await checkWorkflowModel("camelrun/deepseek-flash", platformCtx), {
      ok: true,
      model: "openrouter/deepseek/deepseek-v4.1-flash-1214",
    });
    for (const suffix of ["nitro", "floor", "online", "exacto"] as const) {
      assert.deepEqual(await checkWorkflowModel(`openrouter/openai/gpt-5:${suffix}`, platformCtx), {
        ok: true,
        model: `openrouter/openai/gpt-5:${suffix}`,
      });
    }
    assert.deepEqual(await checkWorkflowModel("OpenRouter/OpenAI/GPT-5:NITRO", platformCtx), {
      ok: true,
      model: "openrouter/openai/gpt-5:nitro",
    });
    assert.deepEqual(await checkWorkflowModel("openai-responses/gpt-5.2", platformCtx), { ok: true, model: "openai/gpt-5.2" });
    assert.deepEqual(await checkWorkflowModel("OpenAI/GPT-5.2", platformCtx), { ok: true, model: "openai/gpt-5.2" });
    for (const id of ["OpenAI/GPT-5", "openai-codex/gpt-5", "openai-responses/gpt-5", "google/gemini-2.5-pro", "openrouter/openai/o3:floor"]) {
      const result = await checkWorkflowModel(id, platformCtx);
      assert.ok(!result.ok && result.code === "model_retired", id);
    }
    assert.deepEqual(await checkWorkflowModel("Azure/GPT-6-Luna", platformCtx), { ok: true, model: "azure/gpt-6-luna" });
    assert.deepEqual(await checkWorkflowModel("CamelRun/Default", platformCtx), { ok: true, model: "azure/gpt-6-luna" });

    // Uncatalogued OpenRouter live-priced ids + :batch rejection
    assert.deepEqual(await checkWorkflowModel("openrouter/acme/live-fast", platformCtx), {
      ok: true,
      model: "openrouter/acme/live-fast",
    });
    assert.deepEqual(await checkWorkflowModel("openrouter/Acme/Live-Fast:NITRO", platformCtx), {
      ok: true,
      model: "openrouter/acme/live-fast:nitro",
    });
    const batchRes = await checkWorkflowModel("openrouter/acme/live-fast:batch", platformCtx);
    assert.equal(batchRes.ok, false);
    if (!batchRes.ok) assert.equal(batchRes.code, "model_unavailable");
    const unseededRes = await checkWorkflowModel("openrouter/acme/missing", platformCtx);
    assert.equal(unseededRes.ok, false);
    if (!unseededRes.ok) assert.equal(unseededRes.code, "unknown_model");

    // openai-codex/* must NEVER inherit platform OPENAI_API_KEY; requires openai-codex key, and still rejects retired models
    const noCodex = await checkWorkflowModel("openai-codex/gpt-6-luna", platformCtx);
    assert.equal(noCodex.ok, false);
    if (!noCodex.ok) {
      assert.equal(noCodex.code, "model_unavailable");
      assert.match(noCodex.message, /openai-codex/);
    }
    const codexCtx = mkCtx({
      "": [{ provider: "openai-codex", models: { "my-custom-v1": { contextWindow: 64_000, maxTokens: 16_384 } } }],
    });
    assert.deepEqual(await checkWorkflowModel("OpenAI-Codex/GPT-6-LUNA", codexCtx), { ok: true, model: "openai-codex/gpt-6-luna" });
    const retiredCodex = await checkWorkflowModel("openai-codex/gpt-4", codexCtx);
    assert.equal(retiredCodex.ok, false);
    if (!retiredCodex.ok) {
      assert.equal(retiredCodex.code, "model_retired");
      assert.equal(retiredCodex.replacement, "openai-codex/gpt-5.6-sol");
    }
    // Tenant-declared custom model id
    assert.deepEqual(await checkWorkflowModel("openai-codex/my-custom-v1", codexCtx), {
      ok: true,
      model: "openai-codex/my-custom-v1",
    });
    // Scoped check: live OpenRouter fails without scoped key
    const scopedUnpriced = await checkWorkflowModel("openrouter/acme/live-fast", platformCtx, "s1");
    assert.equal(scopedUnpriced.ok, false);
    if (!scopedUnpriced.ok) assert.equal(scopedUnpriced.code, "model_unavailable");
  });

  it("compileWorkflowCode allows top-level camelrun/wf shadowing while preserving line offsets and breakout rejection", async () => {
    const env = { CODEMODE_SANDBOX: undefined } as unknown as Pick<Env, "CODEMODE_SANDBOX">;
    assert.equal(await compileWorkflowCode(env, `const camelrun = 1;\nreturn camelrun;`, "unit-shadow-1", inProcessRemote), null);
    assert.equal(await compileWorkflowCode(env, `let wf = 2;\nreturn wf;`, "unit-shadow-2", inProcessRemote), null);

    const err = await compileWorkflowCode(env, `const a = 1;\nconst b = ;\nreturn a;`, "unit-line", inProcessRemote);
    assert.equal(err?.code, "syntax_error");
    assert.match(err?.message ?? "", /SyntaxError/);

    const breakout = await compileWorkflowCode(env, `return 1; }; return true; async () => {`, "unit-breakout", inProcessRemote);
    assert.equal(breakout?.code, "syntax_error");
  });
});

// ---------------------------------------------------------------------------
// 2. E2E in workerd
// ---------------------------------------------------------------------------

const ADMIN_SECRET = "test-admin-secret-wf-step-models";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

describe("workflow step models (workerd)", { timeout: 240_000 }, () => {
  let worker: Awaited<ReturnType<typeof startAgentWorker>> | undefined;
  let base = "";
  let key = "";
  let tempDir = "";

  const api = async (method: string, path: string, body?: unknown, auth = key) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    return { status: res.status, json, text };
  };

  async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = await fn();
      if (v) return v as T;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-wf-step-models-"));
    worker = await startAgentWorker(tempDir, {
      name: "camelrun-wf-step-models-test",
      main: "./fixtures/workflows-entry-worker.ts",
      vars: {
        DURABLE_TASK_ENGINE: "cloudflare_workflows",
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_URL: "",
        DEFAULT_MODEL: "mock/default",
        OPENAI_API_KEY: "test-openai-platform-key",
        AZURE_OPENAI_LUNA_API_KEY: "test-luna-key",
        AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.invalid",
      },
      ...agentBindings({ lineage: true, buckets: true, codemode: true }),
    });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
    key = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "wf-step-models", initialCreditsUsd: 20 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("validates literal models (unknown with nearest fixHint, available ok), warns on dynamic models, and enforces claude policy", async () => {
    // 1. Unknown model in wf.run and wf.agent -> unknown_model with nearest valid model ids in fixHint
    const bad = await api("POST", "/v2/workflows/validate", {
      code: [
        `const a = await wf.run({ config: { model: "azure/gpt-6-lun" } }, "one");`,
        `return await wf.agent("two", { model: "openai/gpt-5-trbo" });`,
      ].join("\n"),
    });
    assert.equal(bad.status, 200, bad.text);
    assert.equal(bad.json.valid, false);
    const modelErrs = bad.json.errors.filter((e: { code: string }) => e.code === "unknown_model");
    assert.equal(modelErrs.length, 2, bad.text);
    assert.equal(modelErrs[0].line, 1);
    assert.match(modelErrs[0].fixHint, /azure\/gpt-6-luna/);
    assert.equal(modelErrs[1].line, 2);
    assert.match(modelErrs[1].fixHint, /openai\/gpt-5/);

    // 2. Available platform + mock models validate cleanly (including definition + model override)
    await api("PUT", "/v2/definitions/wf-model-def", { model: "azure/gpt-6-luna", builtins: [] });
    const ok = await api("POST", "/v2/workflows/validate", {
      code: [
        `const a = await wf.map([1, 2], (n, i, itemWf) => itemWf.run({ config: { model: "azure/gpt-6-luna" } }, "n=" + n));`,
        `const b = await wf.run({ definition: "wf-model-def", model: "openai/gpt-6.1-terra" }, "def");`,
        `return await wf.agent("synth", { model: "openai/gpt-6.2-sol" });`,
      ].join("\n"),
    });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.valid, true, ok.text);
    assert.deepEqual(ok.json.plan.models, ["azure/gpt-6-luna", "openai/gpt-6.1-terra", "openai/gpt-6.2-sol"]);

    // Top-level body.model unknown also fails validate with unknown_model
    const badHostModel = await api("POST", "/v2/workflows/validate", {
      model: "azure/gpt-6-lun",
      code: `return await wf.agent("hi");`,
    });
    assert.equal(badHostModel.json.valid, false);
    assert.ok(badHostModel.json.errors.some((e: { code: string; fixHint: string }) => e.code === "unknown_model" && /azure\/gpt-6-luna/.test(e.fixHint)));

    // 3. Dynamic model expression emits dynamic_model warning and stays valid
    const dyn = await api("POST", "/v2/workflows/validate", {
      code: [
        `const m = "mock/fast";`,
        `return await wf.agent("dyn", { model: m });`,
      ].join("\n"),
    });
    assert.equal(dyn.status, 200, dyn.text);
    assert.equal(dyn.json.valid, true, dyn.text);
    assert.equal(dyn.json.warnings.length, 1);
    assert.equal(dyn.json.warnings[0].code, "dynamic_model");
    assert.equal(dyn.json.warnings[0].line, 2);

    // 4. Claude policy: without an Anthropic key (and no platform ANTHROPIC_API_KEY), claude-* is unavailable
    const claudeTenant = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "wf-claude-policy", initialCreditsUsd: 10 })).apiKey;
    const claudeNoKey = await api("POST", "/v2/workflows/validate", {
      code: [
        `await wf.run({ config: { model: "anthropic/claude-sonnet-5-5" } }, "one");`,
        `return await wf.agent("two", { model: "claude-sonnet-5-5" });`,
      ].join("\n"),
    }, claudeTenant);
    assert.equal(claudeNoKey.json.valid, false, claudeNoKey.text);
    const claudeErrs = claudeNoKey.json.errors.filter((e: { code: string }) => e.code === "unknown_model");
    assert.equal(claudeErrs.length, 2);
    assert.match(claudeErrs[0].message, /Anthropic|API key/i);
    assert.ok(!claudeErrs[0].fixHint.includes("claude-sonnet-5-5"), "unavailable claude model must not be suggested");

    // Runtime rejection of claude-* before spending
    const claudeRunFail = await api("POST", "/v2/workflows", {
      code: `return await wf.run({ config: { model: "anthropic/claude-sonnet-5-5", builtins: [] } }, "nope", { retries: 0 });`,
      waitSeconds: 20,
    }, claudeTenant);
    assert.equal(claudeRunFail.status, 422, claudeRunFail.text);
    assert.equal(claudeRunFail.json.error.code, "model_unavailable");
    assert.equal(claudeRunFail.json.costUsd, 0);

    const claudeAgentFail = await api("POST", "/v2/workflows", {
      code: `return await wf.agent("nope", { model: "claude-sonnet-5-5" });`,
      waitSeconds: 20,
    }, claudeTenant);
    assert.equal(claudeAgentFail.status, 422, claudeAgentFail.text);
    assert.equal(claudeAgentFail.json.error.code, "model_unavailable");
    assert.equal(claudeAgentFail.json.costUsd, 0);

    // Once the tenant adds their own Anthropic key, available claude-* passes validate, while retired claude-* still fails
    const putKey = await api("PUT", "/v2/providers/anthropic", { apiKey: "sk-ant-test-byok-0000" }, claudeTenant);
    assert.equal(putKey.status, 200, putKey.text);

    const claudeWithKey = await api("POST", "/v2/workflows/validate", {
      code: [
        `await wf.run({ config: { model: "anthropic/claude-sonnet-5-5" } }, "one");`,
        `return await wf.agent("two", { model: "claude-sonnet-5-5" });`,
      ].join("\n"),
    }, claudeTenant);
    assert.equal(claudeWithKey.json.valid, true, claudeWithKey.text);

    const claudeRetired = await api("POST", "/v2/workflows/validate", {
      code: `return await wf.agent("old", { model: "anthropic/claude-sonnet-4-5" });`,
    }, claudeTenant);
    assert.equal(claudeRetired.json.valid, false);
    assert.equal(claudeRetired.json.errors[0].code, "unknown_model");
    assert.match(claudeRetired.json.errors[0].fixHint, /anthropic\/claude-sonnet-5-5/);
  });

  it("rejects unknown/unavailable models at runtime before spending and enforces workflowRoster on wf.agent", async () => {
    const beforeAgents = (await api("GET", "/v2/agents?limit=200")).json.agents as Array<{ key: string }>;
    const beforeWfw = new Set(beforeAgents.map((a) => a.key).filter((k) => k.startsWith("wfw_")));

    const badRun = await api("POST", "/v2/workflows", {
      code: `const m = "openai/gpt-99-nope"; return await wf.run({ config: { model: m, builtins: [] } }, "[COST:0.05] never");`,
      waitSeconds: 20,
    });
    assert.equal(badRun.status, 422, badRun.text);
    assert.equal(badRun.json.error.code, "unknown_model");
    assert.equal(badRun.json.costUsd, 0);

    const badAgent = await api("POST", "/v2/workflows", {
      code: `const m = "openai/gpt-99-nope"; return await wf.agent("[COST:0.05] never", { model: m });`,
      waitSeconds: 20,
    });
    assert.equal(badAgent.status, 422, badAgent.text);
    assert.equal(badAgent.json.error.code, "unknown_model");
    assert.equal(badAgent.json.costUsd, 0);

    // workflowRoster refuses model overrides on wf.agent too
    await api("PUT", "/v2/definitions/wf-roster-worker", { model: "mock/echo", builtins: [] });
    await api("PUT", "/v2/agents/wf-roster-host", {
      model: "mock/default",
      builtins: ["workflows"],
      workflowRoster: { definitions: ["wf-roster-worker"] },
    });
    const rosterRes = await api("POST", "/v2/agents/wf-roster-host/workflows", {
      code: `return await wf.agent("hi", { model: "mock/fast" });`,
      wait: true,
    });
    assert.equal(rosterRes.status, 422, rosterRes.text);
    assert.equal(rosterRes.json.error.code, "workflow_target_forbidden");

    const afterAgents = (await api("GET", "/v2/agents?limit=200")).json.agents as Array<{ key: string }>;
    const leaked = afterAgents.filter((a) => a.key.startsWith("wfw_") && !beforeWfw.has(a.key));
    assert.equal(leaked.length, 0, `expected 0 lingering wfw_ agents, got ${leaked.map((a) => a.key).join(", ")}`);
  });

  it("fans out N items on model A via wf.map + itemWf.run and synthesizes on model B via wf.agent with perModel totals, events, and replay cache", async () => {
    const code = [
      `const items = ["alpha", "beta", "gamma", "delta"];`,
      `const mapped = await wf.map(items, async (item, i, itemWf) => {`,
      `  return await itemWf.run({ config: { model: "mock/fast", builtins: [] } }, "[COST:0.002] map-" + item);`,
      `}, { concurrency: 4 });`,
      `const synth = await wf.agent("[COST:0.005] synthesize " + mapped.map((r) => r.text).join("|"), { model: "mock/strong" });`,
      `return { mapped: mapped.map((r) => ({ model: r.model, text: r.text })), synth: { model: synth.model, text: synth.text } };`,
    ].join("\n");

    const res = await api("POST", "/v2/workflows", {
      code,
      idempotencyKey: "fanout-synth-models-1",
      budgetUsd: 1,
      waitSeconds: 30,
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.status, "completed");
    assert.equal(res.json.stepsExecuted, 5);
    assert.equal(res.json.cachedSteps, 0);
    assert.equal(res.json.result.mapped.length, 4);
    for (const item of res.json.result.mapped) {
      assert.equal(item.model, "mock/fast");
      assert.match(item.text, /^\[mock\/fast\] map-/);
    }
    assert.equal(res.json.result.synth.model, "mock/strong");
    assert.match(res.json.result.synth.text, /^\[mock\/strong\] synthesize /);

    assert.deepEqual(Object.keys(res.json.perModel).sort(), ["mock/fast", "mock/strong"]);
    assert.equal(res.json.perModel["mock/fast"].steps, 4);
    assert.ok(
      res.json.perModel["mock/fast"].costUsd >= 0.008 && res.json.perModel["mock/fast"].costUsd < 0.009,
      `expected ~0.008 for mock/fast, got ${res.json.perModel["mock/fast"].costUsd}`,
    );
    assert.equal(res.json.perModel["mock/strong"].steps, 1);
    assert.ok(
      res.json.perModel["mock/strong"].costUsd >= 0.005 && res.json.perModel["mock/strong"].costUsd < 0.006,
      `expected ~0.005 for mock/strong, got ${res.json.perModel["mock/strong"].costUsd}`,
    );
    const summedPerModel = Number(
      (res.json.perModel["mock/fast"].costUsd + res.json.perModel["mock/strong"].costUsd).toFixed(8),
    );
    assert.ok(Math.abs(res.json.costUsd - summedPerModel) < 1e-8, `costUsd ${res.json.costUsd} !== sum ${summedPerModel}`);
    assert.ok(res.json.costUsd >= 0.013 && res.json.costUsd < 0.015, `expected ~0.013, got ${res.json.costUsd}`);

    // GET /v2/workflows/:handle preserves perModel and exposes model on compact workflow events
    const polled = await api("GET", `/v2/workflows/${encodeURIComponent(res.json.taskId)}?cursor=0`);
    assert.equal(polled.status, 200, polled.text);
    assert.deepEqual(polled.json.perModel, res.json.perModel);
    const agentStartedCompact = polled.json.newEvents.find((e: { type: string }) => e.type === "workflow_agent_started");
    const agentEndedCompact = polled.json.newEvents.find((e: { type: string }) => e.type === "workflow_agent_ended");
    assert.equal(agentStartedCompact?.model, "mock/strong");
    assert.equal(agentEndedCompact?.model, "mock/strong");

    // Host agent events include model on workflow_child_started/ended and workflow_agent_started/ended
    const evs = await api("GET", `/v2/agents/${encodeURIComponent(res.json.agentKey)}/events?limit=200`);
    assert.equal(evs.status, 200, evs.text);
    const wfEvents = (evs.json.events as Array<{ type: string; data: Record<string, unknown> }>).filter(
      (e) => e.data.workflowId === res.json.workflowId,
    );
    const childStarts = wfEvents.filter((e) => e.type === "workflow_child_started");
    const childEnds = wfEvents.filter((e) => e.type === "workflow_child_ended");
    const agentStarts = wfEvents.filter((e) => e.type === "workflow_agent_started");
    const agentEnds = wfEvents.filter((e) => e.type === "workflow_agent_ended");
    assert.equal(childStarts.length, 4);
    assert.equal(childEnds.length, 4);
    for (const e of [...childStarts, ...childEnds]) assert.equal(e.data.model, "mock/fast");
    assert.equal(agentStarts.length, 1);
    assert.equal(agentEnds.length, 1);
    assert.equal(agentStarts[0]!.data.model, "mock/strong");
    assert.equal(agentEnds[0]!.data.model, "mock/strong");
    const ended = wfEvents.find((e) => e.type === "workflow_status_ended");
    assert.deepEqual(ended?.data.perModel, res.json.perModel);

    // Ephemeral workers cleaned up
    const agentsAfter = (await api("GET", "/v2/agents?limit=200")).json.agents as Array<{ key: string }>;
    assert.equal(agentsAfter.filter((a) => a.key.startsWith("wfw_")).length, 0);

    // Replay under the same idempotencyKey hits cache (0 executed, 5 cached, $0 cost)
    const replay = await api("POST", "/v2/workflows", {
      code,
      idempotencyKey: "fanout-synth-models-1",
      budgetUsd: 1,
      waitSeconds: 30,
    });
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.stepsExecuted, 0);
    assert.equal(replay.json.cachedSteps, 5);
    assert.equal(replay.json.costUsd, 0);
    assert.deepEqual(replay.json.result, res.json.result);
  });

  it("enforces one shared workflow budget across models and accumulates perModel across pause/resume", async () => {
    const started = await api("POST", "/v2/workflows", {
      budgetUsd: 0.004,
      wait: false,
      code: [
        `const parts = await wf.map([1, 2], (n, i, itemWf) => itemWf.run({ config: { model: "mock/fast", builtins: [] } }, "[DELAY:100][COST:0.003] part-" + n), { concurrency: 1 });`,
        `const final = await wf.agent("[COST:0.005] combine " + parts.map((p) => p.text).join(","), { model: "mock/strong" });`,
        `return { text: final.text, fastAgentMs: parts.map((p) => p.usage.agentMs) };`,
      ].join("\n"),
    });
    assert.equal(started.status, 202, started.text);

    const idle = await waitFor("idle workflow", async () => {
      const r = await api("GET", `/v2/workflows/${encodeURIComponent(started.json.taskId)}`);
      return r.json.status === "idle" ? r.json : null;
    });
    assert.equal(idle.perModel["mock/fast"]?.steps, 2);
    assert.equal(idle.costUsd, idle.perModel["mock/fast"].costUsd);
    assert.equal(idle.perModel["mock/strong"], undefined);

    const resumed = await api(
      "POST",
      `/v2/agents/${encodeURIComponent(started.json.agentKey)}/workflows/${started.json.workflowId}/resume`,
      { budgetUsd: 0.05 },
    );
    assert.equal(resumed.status, 200, resumed.text);

    const done = await waitFor("completed workflow", async () => {
      const r = await api("GET", `/v2/workflows/${encodeURIComponent(started.json.taskId)}`);
      return r.json.status === "completed" ? r.json : null;
    });
    // The resumed workflow returns both pre-pause durations. Agent time is rounded per child.
    const fastAgentMs: number[] = done.result.fastAgentMs;
    assert.equal(fastAgentMs.length, 2);
    assert.ok(fastAgentMs.every(ms => Number.isFinite(ms) && ms > 0));
    const fastCost = fastAgentMs.reduce((sum, ms) => sum + calculateAgentTimeCostUsd(ms), 0.006);
    assert.equal(idle.perModel["mock/fast"].costUsd, Number(fastCost.toFixed(8)));
    assert.deepEqual(done.perModel["mock/fast"], idle.perModel["mock/fast"]);
    assert.deepEqual(Object.keys(done.perModel).sort(), ["mock/fast", "mock/strong"]);
    assert.equal(done.perModel["mock/fast"].steps, 2);
    assert.ok(done.perModel["mock/fast"].costUsd >= 0.006 && done.perModel["mock/fast"].costUsd < 0.007);
    assert.equal(done.perModel["mock/strong"].steps, 1);
    assert.ok(done.perModel["mock/strong"].costUsd >= 0.005 && done.perModel["mock/strong"].costUsd < 0.006);
    const totalPerModel = Number((done.perModel["mock/fast"].costUsd + done.perModel["mock/strong"].costUsd).toFixed(8));
    assert.ok(Math.abs(done.costUsd - totalPerModel) < 1e-8);
  });

  it("validates and executes camelrun.* scripts (including per-step model, mixed wf.*/camelrun.*, unknown method, and compile line offset)", async () => {
    const validCamelrun = await api("POST", "/v2/workflows/validate", {
      code: [
        `const parts = await camelrun.map([1, 2], (n, i, itemWf) => itemWf.run({ config: { model: "azure/gpt-6-luna", builtins: [] } }, "item-" + n));`,
        `return await camelrun.agent("summarize", { model: "openai/gpt-6.2-sol" });`,
      ].join("\n"),
    });
    assert.equal(validCamelrun.status, 200, validCamelrun.text);
    assert.equal(validCamelrun.json.valid, true, validCamelrun.text);
    assert.equal(validCamelrun.json.plan.wfRunCallSites, 1);
    assert.deepEqual(validCamelrun.json.plan.models, ["azure/gpt-6-luna", "openai/gpt-6.2-sol"]);

    const syntaxErr = await api("POST", "/v2/workflows/validate", {
      code: `const x = await camelrun.step("s", () => 1);\nconst broken = ;`,
    });
    assert.equal(syntaxErr.json.valid, false);
    assert.equal(syntaxErr.json.errors[0].code, "syntax_error");
    assert.equal(syntaxErr.json.errors[0].line, 2);

    const badCamelrun = await api("POST", "/v2/workflows/validate", {
      code: [
        `await camelrun.foo("x");`,
        `await camelrun.run({ config: { model: "azure/gpt-6-lun" } }, "y");`,
        `const m = "mock/fast";`,
        `return await camelrun.agent("s", { model: m });`,
      ].join("\n"),
    });
    assert.equal(badCamelrun.json.valid, false);
    assert.equal(badCamelrun.json.errors.some((e: { code: string; fixHint: string }) => e.code === "unknown_wf_method" && /camelrun\./.test(e.fixHint)), true);
    assert.equal(badCamelrun.json.errors.some((e: { code: string; fixHint: string }) => e.code === "unknown_model" && /azure\/gpt-6-luna/.test(e.fixHint)), true);
    assert.equal(badCamelrun.json.warnings.some((w: { code: string; line: number }) => w.code === "dynamic_model" && w.line === 4), true);

    const mixedRun = await api("POST", "/v2/workflows", {
      idempotencyKey: "camelrun-mixed-e2e-1",
      budgetUsd: 1,
      waitSeconds: 30,
      code: [
        `const prefix = await wf.step("tag", () => "pfx");`,
        `const mapped = await camelrun.map(["u", "v"], (x, i, itemWf) => itemWf.run({ config: { model: "mock/fast", builtins: [] } }, "[COST:0.002] " + prefix + ":" + x), { concurrency: 2 });`,
        `const synth = await camelrun.agent("[COST:0.004] synth " + mapped.map((r) => r.text).join(","), { model: "mock/strong" });`,
        `return { same: camelrun === wf, synth: synth.text, models: [mapped[0].model, synth.model] };`,
      ].join("\n"),
    });
    assert.equal(mixedRun.status, 200, mixedRun.text);
    assert.equal(mixedRun.json.status, "completed");
    assert.equal(mixedRun.json.stepsExecuted, 4);
    assert.equal(mixedRun.json.result.same, true);
    assert.deepEqual(mixedRun.json.result.models, ["mock/fast", "mock/strong"]);
    assert.equal(mixedRun.json.perModel["mock/fast"].steps, 2);
    assert.equal(mixedRun.json.perModel["mock/strong"].steps, 1);
  });

  it("validates run-path model variants (:nitro, openai-codex/*, openai-responses/*, case) and top-level camelrun/wf shadowing", async () => {
    const tnt = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "wf-variants", initialCreditsUsd: 10 })).apiKey;
    // Top-level shadowing compiles in validate just like runtime, and keeps syntax error line numbers accurate
    const shadow = await api("POST", "/v2/workflows/validate", {
      code: `const camelrun = 1;\nlet wf = 2;\nreturn camelrun + wf;`,
    }, tnt);
    assert.equal(shadow.status, 200, shadow.text);
    assert.equal(shadow.json.valid, true, shadow.text);

    const shadowSyntax = await api("POST", "/v2/workflows/validate", {
      code: `const camelrun = 1;\nlet wf = 2;\nconst broken = ;\nreturn camelrun;`,
    }, tnt);
    assert.equal(shadowSyntax.json.valid, false, shadowSyntax.text);
    assert.equal(shadowSyntax.json.errors[0].code, "syntax_error");
    assert.equal(shadowSyntax.json.errors[0].line, 3, shadowSyntax.text);

    // openai-codex/gpt-6-luna fails until tenant adds openai-codex key (even with OPENAI_API_KEY set)
    const noCodex = await api("POST", "/v2/workflows/validate", {
      code: `return await camelrun.agent("hi", { model: "openai-codex/gpt-6-luna" });`,
    }, tnt);
    assert.equal(noCodex.json.valid, false, noCodex.text);
    assert.equal(noCodex.json.errors[0].code, "unknown_model");
    assert.match(noCodex.json.errors[0].message, /openai-codex/);

    await api("PUT", "/v2/providers/openai-codex", { apiKey: "sk-codex-test-0000" }, tnt);
    await api("PUT", "/v2/providers/openrouter", { apiKey: "sk-or-test-0000" }, tnt);

    const validVariants = await api("POST", "/v2/workflows/validate", {
      code: [
        `await camelrun.run({ config: { model: "openrouter/openai/gpt-5:nitro" } }, "n");`,
        `await camelrun.run({ config: { model: "openrouter/openai/gpt-5:floor" } }, "f");`,
        `await camelrun.run({ config: { model: "openrouter/openai/gpt-5:online" } }, "o");`,
        `await camelrun.run({ config: { model: "openrouter/openai/gpt-5:exacto" } }, "e");`,
        `await camelrun.run({ config: { model: "openai-codex/gpt-6-luna" } }, "c");`,
        `await camelrun.run({ config: { model: "openai-responses/gpt-6.2-sol" } }, "r");`,
        `return await camelrun.agent("s", { model: "OpenAI/GPT-6.2-SOL" });`,
      ].join("\n"),
    }, tnt);
    assert.equal(validVariants.status, 200, validVariants.text);
    assert.equal(validVariants.json.valid, true, validVariants.text);
  });

  it("skips catalog pre-check when step omits model (outside-catalog host/target/def) and enforces existing-agent model mismatch", async () => {
    await api("PUT", "/v2/agents/outside-host", { model: "custom/outside-catalog-1", builtins: ["workflows"] });
    await api("PUT", "/v2/agents/outside-target", { model: "custom/outside-catalog-2", builtins: [] });
    await api("PUT", "/v2/definitions/outside-def", { model: "custom/outside-catalog-3", builtins: [] });

    // Host on uncatalogued model can run wf.run({ config: { model } }) with no unknown_model failure
    const okStep = await api("POST", "/v2/agents/outside-host/workflows", {
      code: `return await camelrun.run({ config: { model: "mock/fast", builtins: [] } }, "ok");`,
      wait: true,
    });
    assert.equal(okStep.status, 200, okStep.text);
    assert.equal(okStep.json.status, "completed");
    assert.equal(okStep.json.result.model, "mock/fast");

    // Implicit host model / existing target model / definition model must NOT trigger pre-check unknown_model
    for (const [label, script] of [
      ["implicit-config", `return await camelrun.run({ config: { builtins: [] } }, "hi", { retries: 0 });`],
      ["implicit-existing", `return await camelrun.run("outside-target", "hi", { retries: 0 });`],
      ["implicit-definition", `return await camelrun.run({ definition: "outside-def" }, "hi", { retries: 0 });`],
    ] as const) {
      const out = await api("POST", "/v2/agents/outside-host/workflows", { code: script, wait: true });
      assert.notEqual(out.json.error?.code, "unknown_model", `${label}: ${out.text}`);
      assert.notEqual(out.json.error?.code, "model_unavailable", `${label}: ${out.text}`);
      const evs = await api("GET", `/v2/agents/outside-host/events?limit=200`);
      const started = (evs.json.events as Array<{ type: string; data: { workflowId?: string } }>).some(
        (e) => e.type === "workflow_child_started" && e.data.workflowId === out.json.workflowId,
      );
      assert.equal(started, true, `${label} should proceed past pre-check and emit workflow_child_started`);
    }

    // Existing-agent explicit model mismatch -> invalid_request before spending; matching model succeeds
    await api("PUT", "/v2/agents/wf-existing-target", { model: "mock/fast", builtins: [] });
    const mismatch = await api("POST", "/v2/agents/outside-host/workflows", {
      code: `return await camelrun.run("wf-existing-target", "[COST:0.02] mismatch", { model: "mock/strong", retries: 0 });`,
      wait: true,
    });
    assert.equal(mismatch.status, 422, mismatch.text);
    assert.equal(mismatch.json.error.code, "invalid_request");
    assert.equal(mismatch.json.costUsd, 0);

    const matched = await api("POST", "/v2/agents/outside-host/workflows", {
      code: `return await camelrun.run("wf-existing-target", "matched", { model: "mock/fast" });`,
      wait: true,
    });
    assert.equal(matched.status, 200, matched.text);
    assert.equal(matched.json.status, "completed");
    assert.equal(matched.json.result.model, "mock/fast");
  });

  it("carries host spendLimitUsd into ephemeral wf.agent({ model }) worker even with no workflow budgetUsd", async () => {
    await api("PUT", "/v2/agents/wf-host-spend-cap", {
      model: "mock/default",
      builtins: ["workflows"],
      spendLimitUsd: 0.002,
    });

    const overCap = await api("POST", "/v2/agents/wf-host-spend-cap/workflows", {
      code: `return await camelrun.agent("[COST:0.005] over host cap", { model: "mock/strong" });`,
      wait: true,
    });
    assert.equal(overCap.status, 200, overCap.text);
    assert.equal(overCap.json.result.status, "failed", overCap.text);

    const evs = await api("GET", `/v2/agents/wf-host-spend-cap/events?limit=200`);
    const agentEnd = (evs.json.events as Array<{ type: string; data: { workflowId?: string; status?: string; error?: { code?: string } } }>).find(
      (e) => e.type === "workflow_agent_ended" && e.data.workflowId === overCap.json.workflowId,
    );
    assert.equal(agentEnd?.data.status, "failed");
    assert.equal(agentEnd?.data.error?.code, "spend_limit_exceeded");

    const agentsAfter = (await api("GET", "/v2/agents?limit=200")).json.agents as Array<{ key: string }>;
    assert.equal(agentsAfter.some((a) => a.key.startsWith("wfw_")), false, "ephemeral worker should be deleted");

    const underCap = await api("POST", "/v2/agents/wf-host-spend-cap/workflows", {
      code: `return await camelrun.agent("[COST:0.001] under host cap", { model: "mock/strong" });`,
      wait: true,
    });
    assert.equal(underCap.status, 200, underCap.text);
    assert.equal(underCap.json.result.status, "completed");
  });

  it("validate uses resolved host keyScope, and runtime preserves explicit keyScope: null on definitions and configs", async () => {
    const tnt = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "wf-keyscope-val", initialCreditsUsd: 10 })).apiKey;
    await api("PUT", "/v2/agents/workflow-host", {
      model: "mock/default",
      instructions: WORKFLOW_HOST_INSTRUCTIONS,
      builtins: [],
      keyScope: "wf-val-scope",
    }, tnt);

    const noScopedKey = await api("POST", "/v2/workflows/validate", {
      code: `return await camelrun.agent("hi", { model: "openai/gpt-6.2-sol" });`,
    }, tnt);
    assert.equal(noScopedKey.json.valid, false, noScopedKey.text);
    assert.equal(noScopedKey.json.errors[0].code, "unknown_model");
    assert.match(noScopedKey.json.errors[0].message, /wf-val-scope/);

    await api("PUT", "/v2/key-scopes/wf-val-scope/providers/openai", { apiKey: "sk-scoped-openai-0000" }, tnt);
    const withScopedKey = await api("POST", "/v2/workflows/validate", {
      code: `return await camelrun.agent("hi", { model: "openai/gpt-6.2-sol" });`,
    }, tnt);
    assert.equal(withScopedKey.status, 200, withScopedKey.text);
    assert.equal(withScopedKey.json.valid, true, withScopedKey.text);

    // Explicit keyScope: null on a definition must stay null (`!== undefined`) instead of inheriting host's keyScope
    await api("PUT", "/v2/agents/wf-scoped-null-host", {
      model: "mock/default",
      builtins: ["workflows"],
      keyScope: "wf-null-scope",
    });
    await api("PUT", "/v2/definitions/wf-def-inherited", { model: "azure/gpt-6-luna", builtins: [] });
    await api("PUT", "/v2/definitions/wf-def-null-scope", { model: "azure/gpt-6-luna", builtins: [], keyScope: null });

    const inheritedFail = await api("POST", "/v2/agents/wf-scoped-null-host/workflows", {
      code: `return await camelrun.run({ definition: "wf-def-inherited" }, "hi", { model: "azure/gpt-6-luna", retries: 0 });`,
      wait: true,
    });
    assert.equal(inheritedFail.status, 422, inheritedFail.text);
    assert.equal(inheritedFail.json.error.code, "model_unavailable");
    assert.match(inheritedFail.json.error.message, /wf-null-scope/);

    const nullOverride = await api("POST", "/v2/agents/wf-scoped-null-host/workflows", {
      code: `return await camelrun.run({ definition: "wf-def-null-scope" }, "hi", { model: "azure/gpt-6-luna", retries: 0 });`,
      wait: true,
    });
    assert.notEqual(nullOverride.json.error?.code, "model_unavailable", nullOverride.text);
    const evs = await api("GET", `/v2/agents/wf-scoped-null-host/events?limit=200`);
    const startedIds = new Set(
      (evs.json.events as Array<{ type: string; data: { workflowId?: string } }>)
        .filter((e) => e.type === "workflow_child_started")
        .map((e) => e.data.workflowId),
    );
    assert.equal(startedIds.has(inheritedFail.json.workflowId), false);
    assert.equal(startedIds.has(nullOverride.json.workflowId), true);
  });
});
