import assert from "node:assert/strict";
import { test } from "node:test";
import { runNotifyPayload } from "../worker/src/lib/task-notify.ts";
import { queueWorkflowInputRequiredOutbox } from "../worker/src/lib/workflow-notify.ts";

type Prompt = Record<string, unknown>;
type Input = { prompt?: Prompt; promptTruncated?: boolean };

function runInput(prompt: Prompt): Input {
  return runNotifyPayload({
    agentId: "agt", agentKey: "key", runId: "run", eventType: "task.input_required",
    data: { inputId: "inp", kind: "approval", prompt },
  }).input as Input;
}

function workflowInput(prompt: Prompt): Input {
  let message = "";
  const agent = {
    sqlReady: true,
    readConfigOrNull: () => ({ id: "agt", key: "key", tenantId: "tenant" }),
    ctx: { storage: { sql: { exec(query: string, _id: string, body: string) {
      if (query.startsWith("SELECT")) return { toArray: () => [{ state_json: '{"notifyWebhook":"https://example.org"}' }] };
      message = body;
      return { rowsWritten: 1 };
    } } } },
  } as unknown as Parameters<typeof queueWorkflowInputRequiredOutbox>[0];
  assert.ok(queueWorkflowInputRequiredOutbox(agent, "wf", { waitId: "wait", kind: "approval", prompt, expiresAt: 1 }));
  return JSON.parse(message).payload.input;
}

for (const serialize of [runInput, workflowInput]) {
  test(serialize.name + " keeps the original approval at the webhook JSON boundary", () => {
    const person = { id: "channel:telegram:3131", name: "Clara Moss" };
    const original = { tool: "refund", args: { note: "" }, summary: "Refund $240" };
    const full = { ...original, person };
    const baseSize = JSON.stringify(original).length;
    const extra = JSON.stringify(full).length - baseSize;
    for (const size of [3999 - extra, 4000 - extra, 4001 - extra, 3999, 4000, 4001]) {
      original.args.note = "x".repeat(size - baseSize);
      const input = serialize(full);
      assert.deepEqual(input.prompt, size + extra <= 4000 ? full : size <= 4000 ? original : undefined);
      assert.equal(input.promptTruncated, size > 4000 ? true : undefined);
      assert.equal(full.person, person);
    }
  });
}
