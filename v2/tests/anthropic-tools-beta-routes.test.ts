/**
 * Which Anthropic Messages routes send `anthropic-beta: inline-tools-2026-09-15` with a tools array (pi-ai adds it
 * when a request has tools and the model's compat has `supportsMidConvoSystemMessages` and
 * `supportsMidConvoToolChanges`). The history tools put a tools array on requests that had none (facade agents with
 * no tools); this pins, per in-use route, what such a request sends:
 *
 * - direct Anthropic (`anthropic/claude-*` with the flag in pi-ai's catalog): the beta and the tools, as every native
 *   agent with a tool sends today;
 * - Bedrock (bedrock-mantle `apiStyle: "anthropic"`, a bedrock-runtime root, GovCloud declared ids): the tools array
 *   only, never the beta (camelRun's Bedrock models carry no such compat), as today.
 *
 * Vertex has no Anthropic route in camelRun (no provider maps `claude-*` to Vertex), and OpenRouter's Anthropic models
 * go out as OpenAI chat (no `anthropic-beta`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { streamPiModel } from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const SSE = [
  ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
  ["message_stop", { type: "message_stop" }],
].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

const TOOL = {
  name: "history_search",
  description: "Full-text search over this agent's complete conversation history.",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
};

async function send(model: string, opts: { env?: Record<string, unknown>; creds?: Record<string, ProviderCredentials | null>; tools: boolean }) {
  const realFetch = globalThis.fetch;
  let req: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    req = { url, headers, body: JSON.parse(String(init?.body ?? "{}")) };
    return new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    for await (const _ of streamPiModel({
      env: { ANALYTICS: { writeDataPoint() {} }, ...opts.env } as unknown as Env,
      tenantId: "t_beta_routes",
      model,
      ...(opts.creds ? { prefetchedCredentials: opts.creds } : {}),
      messages: [{ role: "user", content: "Reply with exactly: pong", timestamp: 1 }],
      ...(opts.tools ? { tools: [TOOL] } : {}),
      maxOutputTokens: 64,
    } as Parameters<typeof streamPiModel>[0])) { /* drain */ }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(req, "no request was sent");
  const betas = (req.headers["anthropic-beta"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const toolNames = ((req.body.tools ?? []) as Array<{ name: string; defer_loading?: boolean }>).filter((t) => !t.defer_loading).map((t) => t.name);
  return { url: req.url, betas, toolNames };
}

const KEY = "route-key-test";

test("direct Anthropic: a request with tools sends inline-tools and the tools; one without sends neither", async () => {
  for (const id of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]) {
    const withTools = await send(`anthropic/${id}`, { env: { ANTHROPIC_API_KEY: KEY }, creds: { anthropic: null }, tools: true });
    assert.match(withTools.url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
    assert.ok(withTools.betas.includes("inline-tools-2026-09-15"), `${id}: ${withTools.betas.join(",")}`);
    assert.deepEqual(withTools.toolNames, ["history_search"], id);
    const without = await send(`anthropic/${id}`, { env: { ANTHROPIC_API_KEY: KEY }, creds: { anthropic: null }, tools: false });
    assert.ok(!without.betas.includes("inline-tools-2026-09-15"), id);
    assert.deepEqual(without.toolNames, [], id);
  }
});

const BEDROCK: Array<[string, string, ProviderCredentials]> = [
  ["bedrock-mantle (apiStyle anthropic)", "anthropic.claude-opus-5-5", { provider: "amazon-bedrock", apiKey: KEY, baseUrl: "https://bedrock-mantle.us-east-1.api.aws/anthropic", apiStyle: "anthropic" }],
  ["bedrock-runtime root", "us.anthropic.claude-opus-5-5", { provider: "amazon-bedrock", apiKey: KEY, baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" }],
  ...["us-gov.anthropic.claude-opus-5-5", "us-gov.anthropic.claude-sonnet-5-5", "us-gov.anthropic.claude-fable-5-1"].map((id): [string, string, ProviderCredentials] => [
    `GovCloud declared ${id}`,
    id,
    { provider: "amazon-bedrock", apiKey: KEY, baseUrl: "https://bedrock-runtime.us-gov-west-1.amazonaws.com", models: { [id]: { contextWindow: 200_000, maxTokens: 64_000, reasoning: true } } },
  ]),
];

for (const [label, id, record] of BEDROCK) {
  test(`Bedrock, ${label}: the tools array goes out, the inline-tools beta never does`, async () => {
    const withTools = await send(`amazon-bedrock/${id}`, { creds: { "amazon-bedrock": record }, tools: true });
    assert.deepEqual(withTools.toolNames, ["history_search"]);
    assert.ok(!withTools.betas.includes("inline-tools-2026-09-15"), withTools.betas.join(","));
    const without = await send(`amazon-bedrock/${id}`, { creds: { "amazon-bedrock": record }, tools: false });
    assert.deepEqual(without.betas, withTools.betas, "tools change no beta header on Bedrock");
  });
}
