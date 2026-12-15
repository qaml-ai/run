import assert from "node:assert/strict";
import { it } from "node:test";
import { normalizeContext, type Tool } from "@earendil-works/pi-ai";
import { modelsFor } from "./helpers/request-bodies.ts";

function tool(name: string, field: string): Tool {
  return {
    name, description: name,
    parameters: {
      type: "object", required: [field],
      properties: { [field]: { type: "string" }, ...(name === "bash" && { timeout: { type: "number" } }) },
    } as never,
  };
}
const tools = [tool("bash", "command"), tool("codemode", "code"), tool("lookup", "query")];
const context = normalizeContext({ tools, messages: [{ role: "user", content: "hi", timestamp: 1 }] });
const commands = ["# @camelrun-timeout 5\n", "printf 'a", " b'"];

async function request(id: string, transcript = context, deltas = commands) {
  const { models, model } = await modelsFor(id, !id.startsWith("azure/"));
  const item = { type: "custom_tool_call", id: "ctc_bash", call_id: "call_bash", name: "bash" };
  const input = deltas.join("");
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
    ...deltas.map(delta => ({ type: "response.custom_tool_call_input.delta", output_index: 0, delta })),
    { type: "response.custom_tool_call_input.done", output_index: 0, input },
    { type: "response.output_item.done", output_index: 0, item: { ...item, input } },
    { type: "response.completed", response: { id: "resp_test", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  type Declaration = { type: string; name: string; format?: { syntax: string }; input_schema?: unknown; function?: { name: string } };
  let body!: { tools?: Declaration[];
    input: Array<{ type: string; tools?: Declaration[]; call_id: string; id?: string; input?: string }> };
  const stream = models.streamSimple(model, transcript, {
    onPayload: payload => { body = payload as typeof body; },
    fetch: (async () => model.api.endsWith("responses")
      ? new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } })
      : new Response("{}", { status: 400 })) as typeof fetch,
  });
  const parts: string[] = [];
  for await (const ev of stream) if (ev.type === "toolcall_delta") parts.push(ev.delta);
  const result = await stream.result();
  assert.ok(body, result.errorMessage);
  // Native Astra declares tools in the transcript so subsequent turns can add or replace them.
  const declarations = id === "openai/gpt-6.3-astra"
    ? body.input.filter(item => item.type === "additional_tools").flatMap(item => item.tools!)
    : body.tools;
  if (id === "openai/gpt-6.3-astra") assert.equal(body.tools, undefined);
  assert.ok(declarations);
  return { body, declarations, result, parts };
}

for (const id of ["openai/gpt-6.3-astra", "azure/gpt-6.2-sol", "azure/gpt-6-luna"]) {
  it(`${id} streams custom input and replays stored custom and legacy calls with matching results`, async () => {
    const { declarations, result, parts } = await request(id);
    assert.deepEqual(declarations.map(t => [t.name, t.type, t.format?.syntax]), [
      ["bash", "custom", "lark"], ["codemode", "custom", "lark"], ["lookup", "function", undefined],
    ]);
    assert.equal(result.stopReason, "toolUse", result.errorMessage);
    assert.ok(parts.length >= commands.length);
    assert.deepEqual(JSON.parse(parts.join("")), { command: commands.join("") });
    assert.deepEqual(result.content, [{ type: "toolCall", id: "call_bash|ctc_bash", name: "bash", arguments: { command: "printf 'a b'", timeout: 5 } }]);

    const stored = JSON.parse(JSON.stringify({
      messages: [
        ...context.messages,
        { ...result, content: [{ type: "toolCall", id: "call_old|fc_old", name: "codemode", arguments: { code: "return 7" } }] },
        { role: "toolResult", toolCallId: "call_old|fc_old", toolName: "codemode", content: [{ type: "text", text: "7" }], timestamp: 2 },
        result,
        { role: "toolResult", toolCallId: "call_bash|ctc_bash", toolName: "bash", content: [{ type: "text", text: "a b" }], timestamp: 3 },
      ],
    }));
    const snapshot = structuredClone(stored);
    const replay = await request(id, stored);
    assert.deepEqual(stored, snapshot);
    assert.deepEqual(replay.body.input.filter(i => i.call_id).map(i => [i.type, i.call_id, i.id, i.input]), [
      ["custom_tool_call", "call_old", undefined, "return 7"],
      ["custom_tool_call_output", "call_old", undefined, undefined],
      ["custom_tool_call", "call_bash", "ctc_bash", commands.join("")],
      ["custom_tool_call_output", "call_bash", undefined, undefined],
    ]);
  });
}

it("keeps the guard on custom input deltas", async () => {
  const { result } = await request("openai/gpt-6.3-astra", context, Array(12).fill("true; ".repeat(500)));
  assert.match(result.errorMessage ?? "", /runaway_output:.*toolcall/);
});

it("preserves JSON tools on other models, Chat Completions, OpenRouter and Anthropic", async () => {
  for (const id of ["openai/gpt-4.1", "openrouter/openai/gpt-6-luna", "anthropic/claude-sonnet-5-5"]) {
    const { declarations } = await request(id);
    for (const { name } of tools) {
      const actual = declarations.find(t => (t.name ?? t.function?.name) === name);
      assert.ok(id.startsWith("anthropic/") ? actual?.input_schema : actual?.type === "function", id + "/" + name);
    }
  }
});

it("keeps unrelated bash schemas and incompatible historical calls on JSON, even beside custom codemode", async () => {
  const id = "openai/gpt-6.3-astra";
  const { result } = await request(id);
  const messages = [
    ...context.messages.slice(1),
    result,
    { role: "toolResult" as const, toolCallId: "call_bash|ctc_bash", toolName: "bash", content: [{ type: "text" as const, text: "a b" }], isError: false, timestamp: 3 },
  ];
  const replaced = normalizeContext({ tools: [tool("bash", "script"), tools[1]], messages });
  const { body, declarations } = await request(id, replaced);
  assert.deepEqual(declarations.map(t => t.type), ["function", "custom"]);
  const call = body.input.find(i => i.type === "function_call") as unknown as { arguments: string };
  assert.deepEqual(JSON.parse(call.arguments), { command: "printf 'a b'", timeout: 5 });
  assert.ok(body.input.some(i => i.type === "function_call_output" && i.call_id === "call_bash"));

  const bad = structuredClone(normalizeContext({ tools, messages }));
  const prior = bad.messages.find(m => m.role === "assistant")!.content[0];
  assert.ok(prior.type === "toolCall");
  prior.arguments = {};
  const retry = await request(id, bad);
  assert.deepEqual(retry.declarations.map(t => t.type), ["function", "custom", "function"]);
});

it("preserves literal timeout comments outside the valid first line", async () => {
  const command = "# @camelrun-timeout tomorrow\n# @camelrun-timeout 5\nprintf hi";
  const { result } = await request("openai/gpt-6.3-astra", context, [command]);
  const call = result.content[0];
  assert.ok(call.type === "toolCall");
  assert.deepEqual(call.arguments, { command });
});
