/**
 * A local camelRun Worker for the conformance run: the v2 API Worker from source under workerd (wrangler's
 * `unstable_startWorker`, as `v2/tests` boot it), one tenant, and a fake Anthropic Messages API for that tenant's own
 * Anthropic key, so the vendor payloads' Claude model ids (`claude-opus-5-5`) run as written. The tenant's OpenAI key
 * points at the same fake, so OpenAI sessions' turns run as well. Wrangler comes from
 * `v2/node_modules`: the Worker is bundled from `v2/worker/src` with v2's dependencies.
 */
import { mockCodemodeLookup } from "../../v2/worker/src/pi/mock-codemode.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const V2 = fileURLToPath(new URL("../../v2/", import.meta.url));
/** Test-only values for a Worker that lives for one run on 127.0.0.1. */
const ADMIN_SECRET = "conformance-admin";
const VAULT_SECRET = "conformance-vault-secret-32-bytes!!";
/** Each test Worker has its own name (and so its own workflow names). */
const NAME = "camelrun-conformance-test";

export interface LocalWorker {
  origin: string;
  tenantKey: string;
  /** The tenant's Anthropic workspace and organization ids, as `/anthropic` reports them. */
  workspaceId: string;
  organizationId: string;
  /** Requests the fake Anthropic Messages API answered. */
  modelCalls: () => number;
  dispose: () => Promise<void>;
}

/** Extract `[CALL:name {...}]` tool-call directives from a user message, handling nested JSON objects. */
function parseToolCalls(text: string): Array<{ name: string; input: Record<string, unknown> }> {
  const out: Array<{ name: string; input: Record<string, unknown> }> = [];
  const prefix = /\[CALL:([A-Za-z0-9_.:-]+)\s+/g;
  let m: RegExpExecArray | null;
  while ((m = prefix.exec(text)) !== null) {
    const start = m.index + m[0].length;
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escape = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0 || text[end] !== "]") continue;
    try {
      const parsed = JSON.parse(text.slice(start, end)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push({ name: m[1]!, input: parsed as Record<string, unknown> });
      }
    } catch {}
    prefix.lastIndex = end + 1;
  }
  return out;
}

function textOfContent(content: string | Array<{ type?: string; text?: string }> | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n");
}

/**
 * A fake model server speaking both the Anthropic Messages API (`/v1/messages`) and OpenAI Chat Completions
 * (`/chat/completions`). Answers every request with one short streamed text reply, or with tool calls when the
 * latest user message carries `[CALL:<tool> <json>]` directives (and no tool result yet).
 */
function fakeMessagesApi(): { server: Server; calls: () => number } {
  let calls = 0;
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      calls++;
      const rawBody = Buffer.concat(chunks).toString("utf8") || "{}";
      const delayMatch = /\[DELAY:(\d{1,4})\]/.exec(rawBody);
      const delayMs = delayMatch ? Math.min(5000, Number(delayMatch[1])) : 0;
      const respond = () => {
      const isOpenAIChat = (req.url ?? "").includes("/chat/completions");
      let model = isOpenAIChat ? "gpt-5.5" : "claude-sonnet-5-5";
      let toolCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
      try {
        const body = JSON.parse(rawBody) as {
          model?: string;
          system?: string | Array<{ type?: string; text?: string }>;
          tools?: Array<{ name?: string; function?: { name?: string } }>;
          messages?: Array<{ role?: string; content?: string | Array<{ type?: string; text?: string }> }>;
        };
        if (body.model) model = String(body.model);
        const availableTools = new Set<string>();
        for (const t of body.tools ?? []) {
          const name = t?.name ?? t?.function?.name;
          if (name) availableTools.add(name);
        }
        const systemParts: string[] = [];
        if (body.system) systemParts.push(textOfContent(body.system));
        for (const m of body.messages ?? []) {
          if (m?.role === "system") systemParts.push(textOfContent(m.content));
        }
        const lookup = mockCodemodeLookup(systemParts.join("\n"));

        // Ignore trailing mid-conversation system/output_config messages sent by the Anthropic SDK.
        const last = [...(body.messages ?? [])].reverse().find((m) => m?.role !== "system");
        if (last?.role === "user") {
          const blocks = Array.isArray(last.content) ? last.content : null;
          const hasToolResult = blocks?.some((b) => b?.type === "tool_result") ?? false;
          if (!hasToolResult) {
            const parsed = parseToolCalls(textOfContent(last.content));
            toolCalls = parsed.flatMap((tc) => {
              if (availableTools.size === 0 || availableTools.has(tc.name)) return [tc];
              if (availableTools.has("codemode")) {
                const ident = lookup(tc.name);
                if (ident) {
                  return [{ name: "codemode", input: { code: `return await tools.${ident}(${JSON.stringify(tc.input)});` } }];
                }
              }
              return [];
            });
          }
        }
      } catch {}
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (isOpenAIChat) {
        const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
        const base = { id: `chatcmpl_conformance_${calls}`, object: "chat.completion.chunk", created: 1700000000, model };
        if (toolCalls.length > 0) {
          res.end(
            chunk({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: toolCalls.map((tc, i) => ({
                      index: i,
                      id: `call_conformance_${calls}_${i}`,
                      type: "function",
                      function: { name: tc.name, arguments: JSON.stringify(tc.input) },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            }) +
              chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }) +
              "data: [DONE]\n\n",
          );
          return;
        }
        res.end(
          chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] }) +
            chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) +
            "data: [DONE]\n\n",
        );
        return;
      }
      const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      if (toolCalls.length > 0) {
        res.end(
          ev("message_start", { type: "message_start", message: { id: `msg_conformance_${calls}`, type: "message", role: "assistant", content: [], model, stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }) +
            toolCalls
              .map(
                (tc, i) =>
                  ev("content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_conformance_${calls}_${i}`, name: tc.name, input: {} } }) +
                  ev("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.input) } }) +
                  ev("content_block_stop", { type: "content_block_stop", index: i }),
              )
              .join("") +
            ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } }) +
            ev("message_stop", { type: "message_stop" }),
        );
        return;
      }
      res.end(
        ev("message_start", { type: "message_start", message: { id: `msg_conformance_${calls}`, type: "message", role: "assistant", content: [], model, stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }) +
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } }) +
          ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
          ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
          ev("message_stop", { type: "message_stop" }),
      );
      };
      if (delayMs > 0) setTimeout(respond, delayMs);
      else respond();
    });
  });
  return { server, calls: () => calls };
}

export async function startLocalWorker(): Promise<LocalWorker> {
  const require = createRequire(join(V2, "package.json"));
  const wrangler = (await import(pathToFileURL(require.resolve("wrangler")).href)) as typeof import("wrangler");
  const fake = fakeMessagesApi();
  await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  const addr = fake.server.address();
  if (!addr || typeof addr !== "object") throw new Error("fake Messages API did not bind");
  const fakeUrl = `http://127.0.0.1:${addr.port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-conformance-"));
  const configPath = join(dir, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      name: NAME,
      main: join(V2, "tests/fixtures/worker-with-codemode.ts"),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", CAMELFS_VM_PREWARM: "off", DEFAULT_MODEL: "mock/default" },
      r2_buckets: [
        { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
        { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
      ],
      workflows: [
        { name: `${NAME}-agent-deletion`, binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
        { name: `${NAME}-deployment`, binding: "ANTHROPIC_DEPLOYMENT_WORKFLOW", class_name: "AnthropicDeploymentWorkflow" },
        { name: `${NAME}-openai-automation`, binding: "OPENAI_AUTOMATION_WORKFLOW", class_name: "OpenAIAutomationWorkflow" },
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
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }),
  );
  const worker = await wrangler.unstable_startWorker({ config: configPath, dev: { persist: false, logLevel: "none" } });
  const origin = (await worker.url).origin;
  const dispose = async () => {
    await worker.dispose();
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const res = await fetch(`${origin}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
      body: JSON.stringify({ name: "conformance", initialCreditsUsd: 50 }),
    });
    if (!res.ok) throw new Error(`create tenant: ${res.status} ${await res.text()}`);
    const tenantKey = ((await res.json()) as { apiKey: string }).apiKey;
    const auth = { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" };
    // The tenant's own Anthropic key, served by the fake Messages API: Claude model ids run unchanged.
    const put = await fetch(`${origin}/v2/providers/anthropic`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ apiKey: "sk-ant-conformance-fake", baseUrl: fakeUrl }),
    });
    if (!put.ok) throw new Error(`set anthropic provider key: ${put.status} ${await put.text()}`);
    // And an OpenAI key whose endpoint is the same fake (spoken as Chat Completions), so `gpt-5.5` turns run too.
    const putOpenAI = await fetch(`${origin}/v2/providers/openai`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ apiKey: "sk-openai-conformance-fake", baseUrl: fakeUrl, apiStyle: "openai-chat" }),
    });
    if (!putOpenAI.ok) throw new Error(`set openai provider key: ${putOpenAI.status} ${await putOpenAI.text()}`);
    const me = (await (await fetch(`${origin}/v2/me`, { headers: auth })).json()) as { anthropicWorkspaceId?: string; anthropicOrganizationId?: string };
    return { origin, tenantKey, workspaceId: me.anthropicWorkspaceId ?? "", organizationId: me.anthropicOrganizationId ?? "", modelCalls: fake.calls, dispose };
  } catch (err) {
    await dispose();
    throw err;
  }
}
