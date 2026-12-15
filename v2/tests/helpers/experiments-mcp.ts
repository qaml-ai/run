import assert from "node:assert/strict";
import { createMcpClient } from "./mcp-client.ts";
import type { Stack } from "./onboarding.ts";

export async function testExperimentsMcp(stack: Stack, token: string, agentKey: string) {
  const { call } = createMcpClient({
    send: init => stack.ingress("/v2/mcp", { method: "POST", ...init }),
    defaultBearer: token,
  });
  const invoke = async (action: string, args = {}, bearer = token) => {
    const reply = await call("experiments", { action, ...args }, bearer);
    assert.ok(!reply.isError, reply.text);
    return reply.json;
  };
  const input = { agentKey, candidate: { instructions: "Reply in bullet points." }, candidatePercent: 50 };
  const { id, state } = await invoke("create", input);
  assert.equal(state, "draft");
  assert.ok((await invoke("list")).experiments.some((item: { id: string }) => item.id === id));
  const minted = await stack.api(token, "/v2/tokens", { body: { name: "Read experiments", scopes: ["mcp", "agent:read"] } });
  assert.equal(minted.status, 201);
  const { token: readOnly } = await minted.json() as { token: string };
  assert.deepEqual((await invoke("get", { id }, readOnly)).candidate, input.candidate);
  const denied = await call("experiments", { action: "start", id }, readOnly);
  assert.ok(denied.isError);
  assert.match(denied.text, /403 \(forbidden\)/);
  const review = async (id: string) => ({ id, confirm: (await invoke("get", { id })).confirmation });
  assert.ok((await call("experiments", { action: "start", id })).isError);
  assert.equal((await invoke("start", await review(id))).state, "running");
  assert.equal((await invoke("results", { id }, readOnly)).candidate.runs, 0);
  assert.equal((await invoke("stop", { id })).state, "stopped");
  assert.equal((await invoke("promote", await review(id))).state, "promoted");
  const agent = await stack.api(token, `/v2/agents/${agentKey}`);
  assert.equal(((await agent.json()) as { instructions: string }).instructions, input.candidate.instructions);
  assert.equal((await invoke("undo", await review(id))).state, "stopped");
  const saved = await invoke("save", input);
  assert.equal(saved.lifecycle, "Draft");
  const trial = await invoke("test", { id: saved.id, evalSet: "smoke", budget: { maxSpendUsd: 1 } });
  assert.equal((await invoke("get", { id: saved.id })).evalRunId, trial.id);
  assert.equal((await invoke("go_live", await review(saved.id))).lifecycle, "Live");
  assert.equal((await invoke("stop", { id: saved.id })).state, "stopped");
  assert.equal((await invoke("apply", await review(saved.id))).lifecycle, "Applied");
  const draft = await invoke("create", { ...input, candidate: { instructions: "Write one sentence." } });
  assert.equal((await invoke("discard", { id: draft.id })).state, "discarded");
}
