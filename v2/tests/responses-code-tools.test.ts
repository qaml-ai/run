import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { normalizeContext, type Tool } from "@earendil-works/pi-ai";
import { toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import { CODEMODE_SOURCE_GRAMMAR } from "@earendil-works/pi-codemode/source";
import { APPLY_PATCH_GRAMMAR, APPLY_PATCH_INSTRUCTIONS } from "../worker/src/pi/apply-patch-grammar.ts";
import { createCamelRunCodingExtension } from "../worker/src/pi/extensions.ts";
import { responsesCodeTools } from "../worker/src/pi/responses-code-tools.ts";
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

async function request(id: string, transcript = context, deltas = commands, name = "bash") {
  const { models, model } = await modelsFor(id, !id.startsWith("azure/"));
  const item = { type: "custom_tool_call", id: "ctc_" + name, call_id: "call_" + name, name };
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
    input: Array<{ type: string; tools?: Declaration[]; call_id: string; id?: string; input?: string; content?: unknown }> };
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

const builtinPatch = toToolDeclaration(createCamelRunCodingExtension().tools!.find(t => t.name === "apply_patch")!);
const editors = [tool("edit", "path"), tool("write", "path"), builtinPatch];
const coding = normalizeContext({ tools: [...tools, ...editors], messages: [{ role: "user", content: "hi", timestamp: 1 }] });
const patch = ["*** Begin Patch\n*** Add File: hello.txt\n", "+\"hi\"\n*** End Patch"];

// OpenAI Codex (Apache-2.0), 709e721fb1c718dc7c5d126693015fa08b3497b7, codex-rs/core.
// Port of src/tools/handlers/apply_patch_spec_tests.rs, single-environment case.
it("matches Codex's freeform declaration, grammar and patch instructions byte for byte", async () => {
  const { declarations, body } = await request("azure/gpt-6.1-terra", coding, patch, "apply_patch");
  assert.deepEqual(declarations.find(t => t.name === "apply_patch"), {
    type: "custom", name: "apply_patch",
    description: "The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
    format: { type: "grammar", syntax: "lark", definition: APPLY_PATCH_GRAMMAR },
  });
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  // assets/tools/apply_patch.lark and gpt_5_2_prompt.md lines 254–288, both with a final LF.
  assert.equal(sha256(APPLY_PATCH_GRAMMAR), "d6367f4826ed608c424b0a308f3d6163527df63c22513d089b91863552f8bfeb");
  const schema = builtinPatch.parameters as { properties: { patch: { description: string } } };
  assert.equal(sha256(schema.properties.patch.description), "6538ad35bcd16e556dcbd4facccf21fc86424087a8814400b7964c4a25cdb13d");
  assert.deepEqual(body.input.filter(i => typeof i.content === "string").map(i => i.content), [schema.properties.patch.description]);
});

it("preserves a user-defined apply_patch({ patch }) and edit even after replacing the built-in", async () => {
  const tenantPatch = tool("apply_patch", "patch");
  const replacement = { role: "system" as const, content: "", timestamp: 2,
    toolsRemoved: [{ name: "apply_patch" }], toolsAdded: [tenantPatch] };
  const initial = normalizeContext({ tools: [editors[0], tenantPatch], messages: [] });
  const switched = normalizeContext({ messages: [...coding.messages, replacement] });
  for (const id of ["openai/gpt-6.3-astra", "openai/gpt-4.1"]) {
    for (const transcript of [initial, switched]) {
      const { declarations } = await request(id, transcript);
      assert.deepEqual(declarations.filter(t => t.name === "edit" || t.name === "apply_patch").map(t => [t.name, t.type]),
        [["edit", "function"], ["apply_patch", "function"]]);
    }
  }
});

it("keeps pi's native codemode grammar on Terra when patch becomes available", async () => {
  const codemode: Tool = { ...tools[1], constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } } };
  const { declarations } = await request("azure/gpt-6.1-terra",
    normalizeContext({ tools: [tools[0], codemode, ...editors], messages: [] }), patch, "apply_patch");
  assert.deepEqual(declarations.map(t => [t.name, t.type]), [
    ["bash", "function"], ["codemode", "custom"], ["write", "function"], ["apply_patch", "custom"],
  ]);
});

for (const id of ["azure/gpt-6.1-terra", "azure/gpt-6-luna", "azure/gpt-6.2-sol", "openai/gpt-6.3-astra", "openai/gpt-5.5"]) {
  it(`${id} offers V4A instead of edit, keeps write and streams a single patch string`, async () => {
    const { declarations, result, parts } = await request(id, coding, patch, "apply_patch");
    const source = /-(astra|sol|luna)$/.test(id) ? "custom" : "function";
    assert.deepEqual(declarations.map(t => [t.name, t.type]), [
      ["bash", source], ["codemode", source], ["lookup", "function"], ["write", "function"], ["apply_patch", "custom"],
    ]);
    assert.deepEqual(declarations.at(-1)?.format, { type: "grammar", syntax: "lark", definition: APPLY_PATCH_GRAMMAR });
    assert.equal(result.stopReason, "toolUse", result.errorMessage);
    assert.deepEqual(JSON.parse(parts.join("")), { patch: patch.join("") });
    assert.deepEqual(result.content, [{
      type: "toolCall", id: "call_apply_patch|ctc_apply_patch", name: "apply_patch", arguments: { patch: patch.join("") },
    }]);
  });
}

it("selects GPT-5 and later only on OpenAI or Azure Responses, with edit on every other route", async () => {
  const { model } = await modelsFor("openai/gpt-5.5", true);
  for (const [id, provider, api, editor] of [
    ["gpt-5", "openai", "openai-responses", "apply_patch"],
    ["gpt-5.1-codex", "azure", "azure-openai-responses", "apply_patch"],
    ["gpt-6", "openai", "openai-responses", "apply_patch"],
    ["gpt-4.1", "openai", "openai-responses", "edit"],
    ["gpt-oss-120b", "openai", "openai-responses", "edit"],
    ["claude-sonnet-5-5", "azure", "azure-openai-responses", "edit"],
    ["gpt-6.1-terra", "openai", "openai-completions", "edit"],
    ["gpt-6-luna", "openrouter", "openai-responses", "edit"],
    ["gpt-6-luna", "openai-codex", "openai-codex-responses", "edit"],
  ] as const) {
    const { context } = responsesCodeTools({ ...model, id, provider, api }, coding);
    const [head] = context.messages;
    assert.ok(head.role === "system");
    assert.equal(head.sections?.apply_patch, editor === "apply_patch" ? APPLY_PATCH_INSTRUCTIONS : undefined, id);
    assert.deepEqual(head.toolsAdded?.map(t => t.name).sort(), ["bash", "codemode", "lookup", "write", editor].sort(), id);
  }
});

it("replays an edit from Claude, a GPT patch, then switches back with calls and results paired", async () => {
  const id = "openai/gpt-6.3-astra";
  const { result } = await request(id, coding, patch, "apply_patch");
  const edit = { path: "a", edits: [{ oldText: "a", newText: "b" }] };
  const history = normalizeContext({ tools: editors.slice(0, 2), messages: [{ role: "user", content: "edit", timestamp: 1 }] });
  const stored = JSON.parse(JSON.stringify({ messages: [
    ...history.messages,
    { ...result, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-5-5",
      content: [{ type: "toolCall", name: "edit", id: "call_old", arguments: edit }] },
    { role: "toolResult", toolName: "edit", toolCallId: "call_old", content: [{ type: "text", text: "ok" }], timestamp: 2 },
    { role: "system", content: "", toolsAdded: [editors[2]], timestamp: 3 },
    result,
    { role: "toolResult", toolName: "apply_patch", toolCallId: "call_apply_patch|ctc_apply_patch",
      content: [{ type: "text", text: "ok" }], timestamp: 4 },
  ] }));
  const snapshot = structuredClone(stored);
  const replay = await request(id, stored);
  assert.deepEqual(replay.declarations.map(t => t.name), ["write", "apply_patch"]);
  assert.equal(replay.body.input.filter(i => typeof i.content === "string" && i.content.includes(APPLY_PATCH_INSTRUCTIONS)).length, 1);
  assert.deepEqual(replay.body.input.filter(i => i.call_id).map(i => [i.type, i.call_id, i.input]), [
    ["function_call", "call_old", undefined], ["function_call_output", "call_old", undefined],
    ["custom_tool_call", "call_apply_patch", patch.join("")], ["custom_tool_call_output", "call_apply_patch", undefined],
  ]);
  assert.deepEqual(stored, snapshot);
  stored.messages.push({ role: "system", content: "", toolsRemoved: [{ name: "apply_patch" }], timestamp: 5 });
  const back = await request("anthropic/claude-sonnet-5-5", stored);
  assert.ok(!JSON.stringify(back.body).includes("## apply_patch"));
  // Pi appends a deferred placeholder for Anthropic's in-conversation tool updates.
  assert.deepEqual(back.declarations.map(t => t.name), ["edit", "write", "__pi_deferred_placeholder__"]);
  const { messages } = back.body as unknown as { messages: { content: { type: string; id: string; input: object; tool_use_id: string }[] }[] };
  const blocks = messages.flatMap(m => m.content);
  assert.ok(!blocks.some(b => b.type === "tool_addition" || b.type === "tool_removal"));
  const uses = blocks.filter(b => b.type === "tool_use");
  assert.deepEqual(uses.map(b => b.input), [edit, { patch: patch.join("") }]);
  assert.deepEqual(blocks.filter(b => b.type === "tool_result").map(b => b.tool_use_id), uses.map(b => b.id));
  // A narrower toolset can also remove apply_patch without changing models.
  assert.deepEqual((await request(id, stored)).declarations.map(t => t.name), ["edit", "write"]);
});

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
