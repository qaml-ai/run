import { describe, expect, it, vi } from "vitest";
import { ApiError, type api, type BuiltinSuite } from "@/lib/api";
import { sizeDraft } from "@/lib/sandbox-size";
import { changedEdits, draftEdits, draftIsDirty, planAgentSave, saveAgentSettings, withBearer, type AgentEdits } from "@/pages/agent/settings-save";

const agent = {
  id: "agt_1",
  key: "team/bot one",
  model: "anthropic/claude-sonnet-4-5",
  spendLimitUsd: 10,
  instructions: "Be brief.",
  // "skills" is a built-in the console's tool list doesn't show.
  builtins: ["files", "web_fetch", "skills"] satisfies BuiltinSuite[],
  definition: "support-agent",
  tools: [{ name: "lookup", url: "https://tools.example/lookup" }],
  mcpServers: [{ name: "github", url: "https://mcp.example/sse" }],
  skills: ["triage"],
  keyScope: "tenant",
  repoId: "repo_1",
  idleTtlSeconds: 60,
  queue: { mode: "each", windowMs: 0 },
  dreaming: { enabled: false, idleSeconds: 600 },
  language: "en",
  approvalRequired: ["bash"],
};

const allEdits = {
  model: "openai/gpt-5",
  spendLimitUsd: 0,
  instructions: "",
  builtins: ["files", "skills"],
} satisfies AgentEdits;

const modelStep = {
  fields: ["model"],
  method: "PATCH",
  path: "/v2/agents/agt_1/model",
  body: { model: "openai/gpt-5", expectedModel: "anthropic/claude-sonnet-4-5" },
};
const spendStep = {
  fields: ["spendLimitUsd"],
  method: "PATCH",
  path: "/v2/agents/agt_1/spend-limit",
  body: { spendLimitUsd: 0, expectedSpendLimitUsd: 10 },
};
const putStep = {
  fields: ["instructions", "builtins"],
  method: "PUT",
  path: "/v2/agents/team%2Fbot%20one",
  body: { instructions: "", builtins: ["files", "skills"] },
};

describe("planAgentSave", () => {
  it.each<{ name: string; edits: AgentEdits }>([
    { name: "no edits", edits: {} },
    {
      name: "edits equal to the current settings",
      edits: {
        model: agent.model,
        spendLimitUsd: agent.spendLimitUsd,
        instructions: agent.instructions,
        builtins: [...agent.builtins],
      },
    },
    { name: "the same builtins in a different order", edits: { builtins: ["skills", "web_fetch", "files"] } },
    { name: "an empty model", edits: { model: "" } },
    { name: "a whitespace model", edits: { model: " \t\n " } },
  ])("plans no requests for $name", ({ edits }) => {
    expect(changedEdits(agent, edits)).toStrictEqual({});
    expect(planAgentSave(agent, edits)).toStrictEqual([]);
  });

  it("plans no request when only duplicate builtin entries are removed", () => {
    const doubled = { ...agent, builtins: [...agent.builtins, agent.builtins[0]] };
    expect(planAgentSave(doubled, { builtins: [...agent.builtins] })).toStrictEqual([]);
  });

  it("patches the model by id with the current model as a precondition", () => {
    expect(planAgentSave(agent, { model: ` ${allEdits.model} ` })).toStrictEqual([modelStep]);
  });

  it.each([25, 0])("patches the spend limit to %s with the current limit as a precondition", spendLimitUsd => {
    expect(planAgentSave(agent, { spendLimitUsd })).toStrictEqual([
      { ...spendStep, body: { spendLimitUsd, expectedSpendLimitUsd: 10 } },
    ]);
  });

  it.each<{ edits: AgentEdits; fields: string[]; body: Record<string, unknown> }>([
    { edits: { instructions: "" }, fields: ["instructions"], body: { instructions: "" } },
    { edits: { builtins: ["files", "skills"] }, fields: ["builtins"], body: { builtins: ["files", "skills"] } },
    { edits: { instructions: "", builtins: ["files", "skills"] }, fields: putStep.fields, body: putStep.body },
  ])("puts only the changed fields $fields by encoded key", ({ edits, fields, body }) => {
    const steps = planAgentSave(agent, edits);
    expect(steps).toStrictEqual([{ ...putStep, fields, body }]);
    for (const field of [
      "model", "definition", "tools", "mcpServers", "skills", "keyScope", "repoId", "spendLimitUsd",
      "idleTtlSeconds", "queue", "dreaming", "language", "approvalRequired",
    ]) {
      expect(steps[0].body).not.toHaveProperty(field);
    }
  });

  it("plans the model patch, spend limit patch, and key-based put in that order", () => {
    expect(planAgentSave(agent, allEdits)).toStrictEqual([modelStep, spendStep, putStep]);
  });
});

function stubSave(sessionConfig = false) {
  const call = vi.fn<(...args: Parameters<typeof api>) => Promise<unknown>>().mockResolvedValue(undefined);
  const save = (edits: AgentEdits) => saveAgentSettings(agent, edits, <T>(...args: Parameters<typeof api>) => call(...args) as Promise<T>, sessionConfig);
  return { call, save };
}

describe("saveAgentSettings", () => {
  it("uses the session ID for v3 settings and keeps the connection conflict check", async () => {
    const { call, save } = stubSave(true);
    call.mockResolvedValueOnce(agent);
    const edits = { instructions: "Updated", builtins: agent.builtins.slice(1), mcpServers: [] };
    await save(edits);
    expect(call.mock.calls).toStrictEqual([
      ["/v2/agents/agt_1"], ["/v3/sessions/agt_1/config", { method: "PATCH", body: edits }],
    ]);
    call.mockResolvedValueOnce({ ...agent, mcpServers: [] });
    expect((await save(edits)).failed?.error).toMatchObject({ status: 409 });
    expect(call).toHaveBeenCalledTimes(3);
  });

  it.each(["vaultOAuth", "vaultWag"])("preserves a sibling %s binding when editing an MCP bearer", async field => {
    const vault = { name: "vault", url: "https://vault.example/mcp", [field]: {} };
    const current = { ...agent, mcpServers: [...agent.mcpServers, vault] };
    const edits = { mcpServers: [withBearer(agent.mcpServers[0]!, "desk"), vault] };
    const call = vi.fn().mockResolvedValue(current);
    const result = await saveAgentSettings(current, edits, call, true);
    expect(result.saved).toEqual(["mcpServers"]);
    expect(call.mock.calls).toStrictEqual([
      ["/v2/agents/agt_1"], ["/v2/agents/team%2Fbot%20one", { method: "PUT", body: edits }],
    ]);
  });

  it("keeps mixed connection edits in one request", async () => {
    const { call, save } = stubSave(true);
    call.mockResolvedValueOnce(agent);
    const edits = { credentials: [{ credential: "desk" }], mcpServers: [] };
    await save(edits);
    expect(call.mock.calls).toStrictEqual([
      ["/v2/agents/agt_1"], ["/v2/agents/team%2Fbot%20one", { method: "PUT", body: edits }],
    ]);
  });

  it("refuses to put when the current key differs", async () => {
    const { call, save } = stubSave();
    call.mockResolvedValueOnce({ id: agent.id, key: "new-name" });

    const result = await save({ instructions: "" });

    expect(call.mock.calls).toStrictEqual([["/v2/agents/agt_1"]]);
    expect(result).toStrictEqual({
      saved: [],
      failed: { fields: ["instructions"], error: expect.any(ApiError) },
    });
    expect(result.failed?.error).toMatchObject({ status: 409, code: "key_changed" });
  });

  it("refuses to put when the agent lookup returns 404", async () => {
    const { call, save } = stubSave();
    const error = new ApiError(404, "Agent not found", "agent_not_found");
    call.mockRejectedValueOnce(error);

    const result = await save({ instructions: "", builtins: allEdits.builtins });

    expect(call.mock.calls).toStrictEqual([["/v2/agents/agt_1"]]);
    expect(result).toStrictEqual({ saved: [], failed: { fields: ["instructions", "builtins"], error } });
    expect(result.failed?.error).toBe(error);
  });

  it("stops immediately when the model patch fails", async () => {
    const { call, save } = stubSave();
    const error = new ApiError(409, "The agent has work in progress", "agent_busy");
    call.mockRejectedValueOnce(error);

    expect(await save(allEdits)).toStrictEqual({ saved: [], failed: { fields: ["model"], error } });
    expect(call.mock.calls).toStrictEqual([[modelStep.path, { method: "PATCH", body: modelStep.body }]]);
  });

  it("reports the saved model and stops when the spend limit patch fails", async () => {
    const { call, save } = stubSave();
    const error = new ApiError(409, "The agent has work in progress", "agent_busy");
    call.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);

    expect(await save(allEdits)).toStrictEqual({ saved: ["model"], failed: { fields: ["spendLimitUsd"], error } });
    expect(call.mock.calls).toStrictEqual([
      [modelStep.path, { method: "PATCH", body: modelStep.body }],
      [spendStep.path, { method: "PATCH", body: spendStep.body }],
    ]);
  });

  it("verifies the key before putting and reports every saved field in order", async () => {
    const { call, save } = stubSave();
    call.mockImplementation(async path => path === "/v2/agents/agt_1" ? { id: agent.id, key: agent.key } : undefined);

    expect(await save(allEdits)).toStrictEqual({ saved: ["model", "spendLimitUsd", "instructions", "builtins"] });
    expect(call.mock.calls).toStrictEqual([
      [modelStep.path, { method: "PATCH", body: modelStep.body }],
      [spendStep.path, { method: "PATCH", body: spendStep.body }],
      ["/v2/agents/agt_1"],
      [putStep.path, { method: "PUT", body: putStep.body }],
    ]);
  });
});

it("saves and clears only the web provider override", () => {
  const webProviders = { enabled: false };
  expect(planAgentSave(agent, { webProviders })[0]?.body).toEqual({ webProviders });
  expect(planAgentSave({ ...agent, webProviders }, { webProviders: null })[0]?.body).toEqual({ webProviders: null });
});

describe("own-run limits", () => {
  const current = { ...agent, runLimits: { maxCostUsd: 2, maxOutputTokens: null } };

  it("compares parsed amounts and keeps an explicit opt-out when another limit changes", () => {
    expect(draftIsDirty(current, { runLimits: { maxCostUsd: "2.00", maxOutputTokens: "unlimited" } })).toBe(false);
    const draft = { runLimits: { maxCostUsd: " 0.25 ", maxIdenticalToolCalls: "2" } };
    expect(draftIsDirty(current, draft)).toBe(true);
    expect(planAgentSave(current, draftEdits(current, draft).changed)).toEqual([{
      method: "PUT", fields: ["runLimits"], path: putStep.path,
      body: { runLimits: { maxCostUsd: 0.25, maxOutputTokens: null, maxIdenticalToolCalls: 2 } },
    }]);
  });

  it("removes blank overrides, clears the last one with null and omits unchanged limits", () => {
    expect(draftEdits(current, { runLimits: { maxCostUsd: "" } }).changed).toEqual({ runLimits: { maxOutputTokens: null } });
    const clear = draftEdits(current, { runLimits: { maxCostUsd: "", maxOutputTokens: " " } });
    expect(planAgentSave(current, clear.changed)[0]?.body).toEqual({ runLimits: null });
    expect(draftEdits(agent, { runLimits: { maxCostUsd: "", maxOutputTokens: "unlimited" } }).changed)
      .toEqual({ runLimits: { maxOutputTokens: null } });
    expect(draftIsDirty(agent, { runLimits: { maxCostUsd: "" } })).toBe(false);
  });

  it("marks invalid limits dirty and excludes them from the save", () => {
    for (const [key, value] of [
      ["maxCostUsd", "0"], ["maxCostUsd", "Infinity"], ["maxOutputTokens", "10000001"],
      ["maxTurnOutputTokens", "0"], ["streamIdleTimeoutSeconds", "3601"], ["maxTurnDurationSeconds", "7201"],
      ["maxIdenticalToolCalls", "1"], ["maxIdenticalToolCalls", "101"], ["maxOutputTokens", "2.5"],
    ] as const) {
      const draft = { runLimits: { [key]: value } };
      expect(draftIsDirty(agent, draft)).toBe(true);
      const { problems, changed } = draftEdits(agent, draft);
      expect(problems.runLimits?.[key]).toBeTruthy();
      expect(changed).toEqual({});
    }
  });
});

describe("sandbox size", () => {
  const max = { vcpu: 8, memoryMib: 24576, diskMb: 40000 };
  const current = { ...agent, sandbox: { instanceType: max, prewarm: "never", env: { MODE: "test" } } };

  it("accepts the minimum, preserves a saved size and lets the user go back to the deployment default", () => {
    const min = { vcpu: 0.0625, memoryMib: 256, diskMb: 2000 };
    expect(draftIsDirty(current, { sandbox: sizeDraft(max) })).toBe(false);
    expect(planAgentSave(current, { sandbox: { instanceType: { diskMb: 40000, memoryMib: 24576, vcpu: 8 } } })).toEqual([]);
    expect(draftEdits(current, { sandbox: sizeDraft(min) }).changed).toEqual({ sandbox: { instanceType: min } });
    const reset = draftEdits(current, { sandbox: sizeDraft(null) }).changed;
    expect(planAgentSave(current, reset)[0].body).toEqual({ sandbox: { ...current.sandbox, instanceType: null } });
    expect(planAgentSave(current, { instructions: "New text" })[0].body).not.toHaveProperty("sandbox");
  });

  it.each([
    { vcpu: 0.0624 }, { vcpu: 8.01 }, { vcpu: Infinity }, { vcpu: NaN },
    { memoryMib: 255 }, { memoryMib: 24577 }, { memoryMib: 512.5 },
    { diskMb: 1999 }, { diskMb: 40001 }, { diskMb: 3000.5 },
  ])("refuses invalid custom resources %o", overrides => {
    const draft = { sandbox: sizeDraft({ ...max, ...overrides }) };
    expect(draftIsDirty(agent, draft)).toBe(true);
    const { changed, problems } = draftEdits(agent, draft);
    expect(problems.sandbox).toBe(true);
    expect(changed).toEqual({});
  });

  it("does not overwrite a newer environment when changing size", async () => {
    const call = vi.fn().mockResolvedValue({ ...current, sandbox: { ...current.sandbox, prewarm: "always" } });
    const result = await saveAgentSettings(current, { sandbox: { instanceType: "standard-4" } }, call, true);
    expect(result.failed?.error).toMatchObject({ status: 409 });
    expect(call).toHaveBeenCalledTimes(1);
  });
});

it("saves only named credentials and changed MCP authentication, and detaches with an empty list", async () => {
  const credentials = [{ credential: "audit" }];
  const mcpServers = [{ ...agent.mcpServers[0], auth: { type: "credential" as const, credential: "audit" } }];
  const { changed } = draftEdits(agent, { credentials, mcpServers });
  const { call, save } = stubSave();
  call.mockResolvedValueOnce(agent);
  expect(await save(changed)).toEqual({ saved: ["credentials", "mcpServers"] });
  expect(call.mock.calls[1]).toEqual([putStep.path, { method: "PUT", body: { credentials, mcpServers } }]);
  expect(planAgentSave({ ...agent, credentials }, { credentials: [] })[0].body).toEqual({ credentials: [] });
});

it("replaces just the old Authorization header and preserves masked custom headers", () => {
  const server = { ...agent.mcpServers[0], headers: { authorization: "***", extra: "***" } };
  const credentials = [{ credential: "audit" }];
  expect(planAgentSave({ ...agent, mcpServers: [server] }, { credentials })[0].body).toEqual({ credentials });
  expect(withBearer(server, "audit")).toEqual({ ...agent.mcpServers[0], headers: { extra: "***" }, auth: { type: "credential", credential: "audit" } });
  expect(withBearer(server, "")).toEqual(server);
});

it("does not overwrite concurrent attachment changes", async () => {
  const { call, save } = stubSave();
  call.mockResolvedValueOnce({ ...agent, credentials: [{ credential: "other" }] });
  expect((await save({ credentials: [{ credential: "audit" }] })).failed?.error.message).toMatch(/connections changed/);
  expect(call.mock.calls).toEqual([["/v2/agents/agt_1"]]);
});
