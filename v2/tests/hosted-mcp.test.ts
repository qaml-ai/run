import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import ingressWorker from "../ingress/index.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { MCP_ACCEPT, parseSseJsonMessages, readMcpResponse } from "./helpers/mcp-client.ts";

test("v2 hosted tenant MCP (/v2/mcp) and per-agent MCP (/v2/agents/:idOrKey/mcp) end-to-end", async (t) => {
  // 1. Mock OpenAI-compatible LLM server (supports BOTH OpenAI Responses API `/v1/responses` AND Chat Completions `/v1/chat/completions`, plus normal replies, SLOW_TURN, and ask_human tool calls)
  const extractText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
        .join("");
    }
    return String(content ?? "");
  };

  const llmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        messages?: Array<{ role: string; content?: unknown }>;
        input?: Array<{ type?: string; role?: string; content?: unknown; output?: unknown }>;
      };
      const isResponsesApi = (req.url ?? "").includes("/responses") || Array.isArray(body.input);

      const respond = (kind: "reply" | "tool_result" | "ask_human", text: string) => {
        res.setHeader("Content-Type", "text/event-stream");
        if (isResponsesApi) {
          if (kind === "ask_human") {
            const argsStr = JSON.stringify({
              question: "Which environment should I deploy to?",
              options: ["staging", "production"],
            });
            res.end(
              `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_human_1", call_id: "call_human_1", name: "ask_human", arguments: "" } })}\n\n` +
              `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_human_1", call_id: "call_human_1", name: "ask_human", arguments: argsStr } })}\n\n` +
              `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_mock_human", status: "completed", usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } } })}\n\n`,
            );
            return;
          }
          res.end(
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_mock", role: "assistant", status: "in_progress", content: [] } })}\n\n` +
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text })}\n\n` +
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_mock", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_mock_text", status: "completed", usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } } })}\n\n`,
          );
          return;
        }

        if (kind === "ask_human") {
          const argsStr = JSON.stringify({
            question: "Which environment should I deploy to?",
            options: ["staging", "production"],
          });
          res.end(
            `data: ${JSON.stringify({ id: "chatcmpl_h", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_human_1", type: "function", function: { name: "ask_human", arguments: argsStr } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 15, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
          );
          return;
        }

        res.end(
          `data: ${JSON.stringify({ id: "chatcmpl_t", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8 } })}\n\ndata: [DONE]\n\n`,
        );
      };

      if (isResponsesApi) {
        const items = body.input ?? [];
        const last = items.at(-1);
        if (last?.type === "function_call_output") {
          const outText = typeof last.output === "string" ? last.output : JSON.stringify(last.output ?? "");
          respond("tool_result", `Confirmed after input: ${outText}`);
          return;
        }
        const userItems = items.filter((m) => m.role === "user");
        const lastUserText = extractText(userItems.at(-1)?.content ?? "");
        const delayMs = lastUserText.includes("HOLD_TURN") ? 2_500 : lastUserText.includes("SLOW_TURN") ? 120 : 0;
        setTimeout(() => {
          if (lastUserText.includes("NEEDS_INPUT")) {
            respond("ask_human", "");
          } else {
            respond("reply", `Reply: ${lastUserText}`);
          }
        }, delayMs);
        return;
      }

      const messages = body.messages ?? [];
      const last = messages.at(-1);
      if (last?.role === "tool") {
        respond("tool_result", `Confirmed after input: ${extractText(last.content)}`);
        return;
      }
      const userMsgs = messages.filter((m) => m.role === "user");
      const lastUserText = extractText(userMsgs.at(-1)?.content ?? "");
      if (lastUserText.includes("NEEDS_INPUT")) {
        respond("ask_human", "");
        return;
      }
      respond("reply", `Reply: ${lastUserText}`);
    });
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
  t.after(() => llmServer.close());
  const llmPort = (llmServer.address() as { port: number }).port;

  // 2. Mock CamelFS HTTP server for repo file tools (list_repos, list_files, read_file, write_file, grep_files)
  let commitCounter = 1;
  const repoFiles = new Map<string, Map<string, string>>();
  const camelfsServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {};
      res.setHeader("Content-Type", "application/json");

      if (req.method === "POST" && url.pathname === "/v1/lineages") {
        const lineage = String(body.lineage || `lin_${commitCounter++}`);
        repoFiles.set(lineage, new Map());
        res.end(
          JSON.stringify({
            lineage,
            defaultRef: "refs/heads/main",
            commit: `cmt_${commitCounter++}`,
            tree: "tree_init",
          }),
        );
        return;
      }

      const lineageMatch = /^\/v1\/lineages\/([^/]+)\/(write|read|ls|grep|refs)$/.exec(
        url.pathname,
      );
      if (lineageMatch) {
        const lineage = decodeURIComponent(lineageMatch[1]!);
        const op = lineageMatch[2]!;
        const files = repoFiles.get(lineage) ?? new Map<string, string>();
        repoFiles.set(lineage, files);

        if (op === "write") {
          const changed: string[] = [];
          for (const put of (body.puts ?? []) as Array<{ path: string; content?: string }>) {
            files.set(put.path, put.content ?? "");
            changed.push(put.path);
          }
          const commit = `cmt_${commitCounter++}`;
          res.end(
            JSON.stringify({
              commit,
              tree: `tree_${commit}`,
              changed,
              totalBytes: [...files.values()].reduce((acc, v) => acc + v.length, 0),
            }),
          );
          return;
        }

        if (op === "ls") {
          const prefix = url.searchParams.get("path") ?? "";
          const entries = [...files.entries()]
            .filter(([p]) => !prefix || p.startsWith(prefix))
            .map(([path, content]) => ({
              path,
              type: "file",
              size: content.length,
              mode: 0o644,
              hash: `h_${path}`,
            }));
          res.end(JSON.stringify({ commit: `cmt_${commitCounter}`, entries }));
          return;
        }

        if (op === "read") {
          const filePath = url.searchParams.get("path") ?? "";
          if (!files.has(filePath)) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: { code: "not_found", message: "File not found" } }));
            return;
          }
          const content = files.get(filePath)!;
          res.end(
            JSON.stringify({
              commit: `cmt_${commitCounter}`,
              path: filePath,
              size: content.length,
              mode: 0o644,
              binary: false,
              content,
              base64: null,
            }),
          );
          return;
        }

        if (op === "grep") {
          const pattern = String(body.pattern ?? "");
          const pathPrefix = body.pathPrefix ? String(body.pathPrefix) : "";
          const matches: Array<{ path: string; line: number; column: number; text: string }> = [];
          for (const [path, content] of files.entries()) {
            if (pathPrefix && !path.startsWith(pathPrefix)) continue;
            content.split("\n").forEach((lineText, idx) => {
              const col = lineText.indexOf(pattern);
              if (col >= 0) {
                matches.push({ path, line: idx + 1, column: col + 1, text: lineText });
              }
            });
          }
          res.end(JSON.stringify({ commit: `cmt_${commitCounter}`, matches }));
          return;
        }

        if (op === "refs") {
          res.end(
            JSON.stringify({
              refs: [
                {
                  name: "refs/heads/main",
                  commit: `cmt_${commitCounter}`,
                  tree: "tree_head",
                  updatedAt: Date.now(),
                },
              ],
            }),
          );
          return;
        }
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: "not_found", message: url.pathname } }));
    });
  });
  await new Promise<void>((resolve) => camelfsServer.listen(0, "127.0.0.1", resolve));
  t.after(() => camelfsServer.close());
  const camelfsPort = (camelfsServer.address() as { port: number }).port;

  // 3. Start isolated v2 Worker via Wrangler
  const dir = mkdtempSync(join(tmpdir(), "v2-hosted-mcp-"));
  const config = join(dir, "wrangler.json");
  const admin = "fixture-mcp-admin";
  writeFileSync(
    config,
    JSON.stringify({
      name: "v2-hosted-mcp-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        DURABLE_TASK_ENGINE: "cloudflare_workflows",
        ADMIN_SECRET: admin,
        VAULT_SECRET: "fixture-mcp-vault-32-bytes-minimum",
        PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev",
        CAMELFS_URL: `http://127.0.0.1:${camelfsPort}`,
        CAMELFS_DEV_TOKEN: "dev-camelfs-token",
        DEFAULT_MODEL: "openai/gpt-4o-mini",
        VOICE_PUBLIC_URL: "https://run.camelai.com",
      },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "mcp-test-media" }],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
        ],
      },
      workflows: [{ name: "mcp-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://run.camelai.com";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;

  const tenant = await CamelRun.createTenant({
    baseUrl: origin,
    fetch: fetcher,
    adminKey: admin,
    name: "mcp-test-tenant",
    initialCreditsUsd: 10,
  });

  // Configure BYOK openai provider pointing at our local mock LLM
  const provRes = await worker.fetch(`${origin}/v2/providers/openai`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${tenant.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      apiKey: "sk-mock-openai",
      baseUrl: `http://127.0.0.1:${llmPort}/v1`,
    }),
  });
  assert.equal(provRes.status, 200);

  const postMcp = (
    path: string,
    payload: unknown,
    token?: string,
    extraHeaders: Record<string, string> = {},
  ) =>
    worker.fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
        Accept: MCP_ACCEPT,
        ...extraHeaders,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });

  // ---- A. CORS preflight, 401 WWW-Authenticate, 405 Method Not Allowed, Protected Resource Metadata ----

  for (const path of ["/v2/mcp", "/mcp", "/v2/agents/helper/mcp"]) {
    const preflight = await worker.fetch(`${origin}${path}`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204, `OPTIONS ${path}`);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Mcp-Session-Id/);
    assert.match(preflight.headers.get("access-control-expose-headers") ?? "", /WWW-Authenticate/);
    assert.equal(preflight.headers.get("access-control-max-age"), "86400");

    const unauth = await postMcp(path, { jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(unauth.status, 401, `unauth ${path}`);
    const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
    const expectedMetaUrl = `https://run.camelai.com/.well-known/oauth-protected-resource${path}`;
    assert.match(wwwAuth, new RegExp(`^Bearer resource_metadata="${expectedMetaUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
    assert.match(wwwAuth, /scope="agents"/);
    assert.equal(unauth.headers.get("access-control-allow-origin"), "*");

    const badAuth = await postMcp(
      path,
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      "cr_live_invalid_token",
    );
    assert.equal(badAuth.status, 401, `badAuth ${path}`);
    assert.match(badAuth.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  }

  // Protected-resource metadata endpoints (RFC 9728 root, /mcp, /v2/mcp, and per-agent)
  for (const [metaPath, expectedResource] of [
    ["/.well-known/oauth-protected-resource", "https://run.camelai.com/mcp"],
    ["/.well-known/oauth-protected-resource/mcp", "https://run.camelai.com/mcp"],
    ["/.well-known/oauth-protected-resource/v2/mcp", "https://run.camelai.com/v2/mcp"],
    [
      "/.well-known/oauth-protected-resource/v2/agents/helper/mcp",
      "https://run.camelai.com/v2/agents/helper/mcp",
    ],
  ] as const) {
    const metaRes = await worker.fetch(`${origin}${metaPath}`);
    assert.equal(metaRes.status, 200, `GET ${metaPath}`);
    const metaJson = (await metaRes.json()) as {
      resource: string;
      scopes_supported: string[];
      bearer_methods_supported: string[];
    };
    assert.equal(metaJson.resource, expectedResource, `resource for ${metaPath}`);
    assert.deepEqual(metaJson.scopes_supported, metaPath.includes("/agents/") ? ["agents"] : ["agents", "credential:read", "credential:write"]);
    assert.deepEqual(metaJson.bearer_methods_supported, ["header"]);
  }

  // OAuth 2.1 Authorization Server discovery returns 200 RFC 8414 metadata + CORS
  const asPreflight = await worker.fetch(`${origin}/.well-known/oauth-authorization-server`, {
    method: "OPTIONS",
  });
  assert.equal(asPreflight.status, 204);
  assert.equal(asPreflight.headers.get("access-control-allow-origin"), "*");
  const asRes = await worker.fetch(`${origin}/.well-known/oauth-authorization-server`);
  assert.equal(asRes.status, 200);
  assert.equal(asRes.headers.get("access-control-allow-origin"), "*");
  const asJson = (await asRes.json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
  };
  assert.ok(asJson.authorization_endpoint.endsWith("/oauth/authorize"));
  assert.ok(asJson.token_endpoint.endsWith("/oauth/token"));
  assert.ok(asJson.registration_endpoint.endsWith("/oauth/register"));

  // 405 on GET / DELETE once authenticated on /v2/mcp
  for (const method of ["GET", "DELETE"]) {
    const res = await worker.fetch(`${origin}/v2/mcp`, {
      method,
      headers: { Authorization: `Bearer ${tenant.apiKey}` },
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
  }

  // ---- B. Tenant Hosted MCP (`/v2/mcp`): initialize, tools/list, account, definitions, agents, runs, inputs ----

  const initRes = await postMcp(
    "/v2/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    },
    tenant.apiKey,
  );
  assert.equal(initRes.status, 200);
  const initParsed = await readMcpResponse(initRes);
  assert.equal(initParsed.resultMsg?.result?.serverInfo?.name, "camelrun");
  assert.equal(initParsed.resultMsg?.result?.protocolVersion, "2025-03-26");
  assert.ok(initParsed.resultMsg?.result?.capabilities?.resources, "tenant initialize advertises resources");
  assert.ok(initParsed.resultMsg?.result?.capabilities?.prompts, "tenant initialize advertises prompts");
  assert.ok(initParsed.resultMsg?.result?.capabilities?.logging, "tenant initialize advertises logging");
  assert.ok(initParsed.resultMsg?.result?.capabilities?.completions, "tenant initialize advertises completions");
  assert.match(String(initParsed.resultMsg?.result?.instructions ?? ""), /Omit model in upsert_agent.*azure\/gpt-6-luna/);

  const listToolsRes = await postMcp(
    "/v2/mcp",
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    tenant.apiKey,
  );
  assert.equal(listToolsRes.status, 200);
  const listedTools = (await readMcpResponse(listToolsRes)).resultMsg?.result?.tools as Array<{
    name: string;
    description?: string;
    inputSchema: { properties: Record<string, { description?: string }> };
  }>;
  for (const name of ["upsert_definition", "upsert_agent", "configure_agent"]) {
    assert.equal(listedTools.find(tool => tool.name === name)?.inputSchema.properties.idleTtlSeconds?.description,
      "Accepted for compatibility; has no effect. Idle agents are never expired");
  }
  assert.match(listedTools.find(tool => tool.name === "list_models")?.description ?? "", /starterCreditModel/);
  assert.match(listedTools.find(tool => tool.name === "upsert_definition")?.inputSchema.properties.model?.description ?? "", /Omit/);
  assert.match(listedTools.find(tool => tool.name === "upsert_agent")?.inputSchema.properties.model?.description ?? "", /Omit.*starter credit/);
  const toolNames = new Set(listedTools.map((tool) => tool.name));
  for (const expected of [
    "whoami",
    "list_models",
    "get_billing",
    "read_docs",
    "list_definitions",
    "get_definition",
    "upsert_definition",
    "delete_definition",
    "definition_agents",
    "list_skills",
    "get_skill",
    "upsert_skill",
    "delete_skill",
    "list_agents",
    "get_agent",
    "upsert_agent",
    "start_agent",
    "configure_agent",
    "fork_agent",
    "delete_agent",
    "send_message",
    "get_run",
    "task_status",
    "get_history",
    "list_inputs",
    "answer_input",
    "abort_agent",
    "list_schedules",
    "add_schedule",
    "delete_schedule",
    "list_repos",
    "list_files",
    "read_file",
    "write_file",
    "grep_files",
  ]) {
    assert.ok(toolNames.has(expected), `Missing tool ${expected}`);
  }
  assert.equal(toolNames.has("list_waits"), false, "duplicate list_waits tool should be removed");

  let rpcId = 10;
  const callTenantTool = async (
    name: string,
    args: Record<string, unknown>,
    progressToken?: string,
  ) => {
    const res = await postMcp(
      "/v2/mcp",
      {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          ...(progressToken ? { _meta: { progressToken } } : {}),
        },
      },
      tenant.apiKey,
    );
    assert.equal(res.status, 200, `tools/call ${name} failed with ${res.status}`);
    const parsed = await readMcpResponse(res);
    const result = parsed.resultMsg?.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    return {
      isError: Boolean(result?.isError),
      rawText: result?.content?.[0]?.text ?? "",
      json: () => JSON.parse(result?.content?.[0]?.text ?? "{}"),
      messages: parsed.messages,
      contentType: parsed.contentType,
    };
  };

  // Account & billing & models
  const whoami = await callTenantTool("whoami", {});
  assert.equal(whoami.isError, false);
  assert.equal(whoami.json().tenantId, tenant.tenantId);
  assert.ok(typeof whoami.json().defaultModel === "string" && whoami.json().defaultModel.length > 0);

  const billing = await callTenantTool("get_billing", {});
  assert.equal(billing.isError, false);
  assert.equal(billing.json().balanceUsd, 10);
  assert.equal(billing.json().usage, undefined);
  assert.equal(billing.json().recent, undefined);
  const billingDetail = await callTenantTool("get_billing", { detail: true });
  assert.equal(billingDetail.isError, false);
  assert.ok(Array.isArray(billingDetail.json().usage));
  assert.ok(Array.isArray(billingDetail.json().recent));

  const models = await callTenantTool("list_models", { available: true, provider: "openai", limit: 100 });
  assert.equal(models.isError, false);
  assert.ok((models.json().models as Array<{ id: string }>).some((m) => m.id === "openai/gpt-4o-mini"));

  assert.ok((models.json().models as Array<{ id: string }>).some((m) => m.id === "openai/gpt-6.3-astra"));

  // list_models: a compact first page with the total and the default model, small enough for any agent's tool output
  // (dogfood-1: the unpaged list was 88,742 characters, over Claude Code's limit).
  const firstPage = await callTenantTool("list_models", { available: false });
  assert.equal(firstPage.isError, false);
  assert.ok(firstPage.rawText.length < 8_000, `default list_models reply is ${firstPage.rawText.length} chars`);
  const page1 = firstPage.json();
  assert.equal(page1.models.length, 30);
  assert.ok(page1.total > 30 && page1.nextCursor);
  assert.equal(page1.defaultModel, whoami.json().defaultModel);
  assert.equal(page1.models[0].maxTokens, undefined, "compact by default");
  assert.ok("contextWindow" in page1.models[0] && "reasoning" in page1.models[0]);
  const page2 = (await callTenantTool("list_models", { available: false, cursor: page1.nextCursor })).json();
  assert.equal(page2.total, page1.total);
  const ids = [...page1.models, ...page2.models].map((m: { id: string }) => m.id);
  assert.equal(new Set(ids).size, ids.length, "pages do not overlap");
  const flash = (await callTenantTool("list_models", { available: false, query: "camelrun/deepseek-flash" })).json();
  assert.equal(flash.total, 1);
  assert.equal(flash.models[0].id, "openrouter/deepseek/deepseek-v4.1-flash-1214");
  assert.deepEqual(flash.models[0].aliases, ["camelrun/deepseek-flash"]);
  assert.equal(flash.models[0].cost, null);
  assert.equal(flash.models[0].pricingNote, "At cost via OpenRouter");
  const rest = await worker.fetch(`${origin}/v2/models?q=camelrun/deepseek-flash&available=false&detail=false`, {
    headers: { Authorization: `Bearer ${tenant.apiKey}` },
  });
  assert.deepEqual(await rest.json(), flash.models);
  const luna = (await callTenantTool("list_models", { available: false, query: "gpt-6-luna", provider: "azure" })).json();
  assert.deepEqual(luna.models.map((m: { id: string }) => m.id), ["azure/gpt-6-luna"]);
  assert.equal(luna.total, 1);
  assert.equal(luna.nextCursor, undefined);
  const byDefault = await callTenantTool("list_models", {});
  assert.ok(byDefault.rawText.length < 8_000, `list_models({}) reply is ${byDefault.rawText.length} chars`);
  assert.ok(byDefault.rawText.startsWith('{"defaultModel"'), "metadata comes before the models");
  assert.ok(byDefault.json().models.every((m: { available: boolean }) => m.available));
  assert.ok((await callTenantTool("list_models", { reasoning: false, limit: 100 })).json().models
    .every((m: { reasoning: boolean }) => !m.reasoning));
  const badCursor = await callTenantTool("list_models", { cursor: "nope" });
  assert.equal(badCursor.isError, true);
  assert.match(badCursor.rawText, /invalid_cursor|Invalid pagination cursor/);
  const detailed = (await callTenantTool("list_models", { available: false, query: "gpt-6-luna", provider: "azure", detail: true })).json();
  assert.equal(typeof detailed.models[0].maxTokens, "number", "detail: true returns the full object");
  assert.ok(Array.isArray(detailed.models[0].input));

  // read_docs
  const docsIndex = await callTenantTool("read_docs", {});
  assert.equal(docsIndex.isError, false);
  assert.match(docsIndex.rawText, /CamelRun v2 Documentation Index/);
  const docsOverview = await callTenantTool("read_docs", { topic: "overview" });
  assert.equal(docsOverview.isError, false);
  assert.match(docsOverview.rawText, /\$1 in starter credit/);
  assert.match(docsOverview.rawText, /azure\/gpt-6-luna/);
  const docsQuickstart = await callTenantTool("read_docs", { topic: "quickstart" });
  assert.equal(docsQuickstart.isError, false);
  assert.equal(docsQuickstart.rawText, docsOverview.rawText);
  const docsCodemode = await callTenantTool("read_docs", { topic: "codemode" });
  assert.match(docsCodemode.rawText, /builtinTools/);
  assert.match(docsCodemode.rawText, /camelrun\.extract/);
  assert.match(docsCodemode.rawText, /camelrun\.decide/);
  const docsDecisions = await callTenantTool("read_docs", { path: "guides/decisions.md" });
  assert.match(docsDecisions.rawText, /camelrun\.decide/);
  assert.match(docsDecisions.rawText, /Default cloudflare\/clef-2/);
  const docsWorkflows = await callTenantTool("read_docs", { topic: "workflows" });
  assert.equal(docsWorkflows.isError, false);
  const docsEvals = await callTenantTool("read_docs", { topic: "evals" });
  assert.equal(docsEvals.isError, false);
  const docsSchedules = await callTenantTool("read_docs", { topic: "schedules" });
  assert.equal(docsSchedules.isError, false);
  assert.match(docsSchedules.rawText, /add_schedule/);

  // Skills CRUD via MCP
  const upsertedSkill = await callTenantTool("upsert_skill", {
    slug: "ops/deploy-check",
    markdown: "# Deploy Check\nAlways verify typecheck and tests.\n",
    description: "Pre-deploy checklist",
    tags: ["ops", "deploy"],
  });
  assert.equal(upsertedSkill.isError, false);
  assert.equal(upsertedSkill.json().slug, "ops/deploy-check");

  const listedSkills = await callTenantTool("list_skills", { prefix: "ops/" });
  assert.equal(listedSkills.isError, false);
  assert.equal(listedSkills.json().skills.length, 1);

  const gotSkill = await callTenantTool("get_skill", { slug: "ops/deploy-check" });
  assert.equal(gotSkill.isError, false);
  assert.match(gotSkill.json().markdown, /Always verify typecheck/);

  // MCP Resources, templates, prompts, logging, ping, completions on tenant MCP (`/v2/mcp` and `/mcp`)
  const rpcMcp = async (
    path: string,
    method: string,
    params: Record<string, unknown> = {},
    token = tenant.apiKey,
    extraHeaders: Record<string, string> = {},
  ) => {
    const res = await postMcp(path, { jsonrpc: "2.0", id: rpcId++, method, params }, token, extraHeaders);
    const parsed = await readMcpResponse(res);
    return { status: res.status, headers: res.headers, msg: parsed.resultMsg ?? {} };
  };

  const tenantResources = await rpcMcp("/v2/mcp", "resources/list");
  assert.equal(tenantResources.status, 200);
  const listedResources = tenantResources.msg.result?.resources as Array<{
    uri: string;
    name: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }>;
  assert.ok(listedResources.length >= 11, `expected docs + skill resources, got ${listedResources.length}`);
  for (const topic of ["index", "overview", "mcp", "agents", "workflows", "schedules", "camelfs", "skills", "evals", "auth"]) {
    const item = listedResources.find((r) => r.uri === `camelrun://docs/${topic}`);
    assert.ok(item, `missing resource camelrun://docs/${topic}`);
    assert.ok(item.name && item.title && item.description, `incomplete metadata on ${item.uri}`);
    assert.equal(item.mimeType, "text/markdown");
  }
  const skillResEntry = listedResources.find((r) => r.uri === "camelrun://skills/ops/deploy-check");
  assert.ok(skillResEntry, "expected tenant skill in resources/list");
  assert.equal(skillResEntry.mimeType, "text/markdown");

  for (const [uri, expectedText] of [
    ["camelrun://docs/index", docsIndex.rawText],
    ["camelrun://docs/overview", docsOverview.rawText],
    ["camelrun://docs/quickstart", docsQuickstart.rawText],
    ["camelrun://docs/decisions", docsDecisions.rawText],
    ["camelrun://docs/workflows", docsWorkflows.rawText],
    ["camelrun://docs/evals", docsEvals.rawText],
  ] as const) {
    const readRes = await rpcMcp("/mcp", "resources/read", { uri });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.msg.error, undefined, `resources/read ${uri}: ${JSON.stringify(readRes.msg.error)}`);
    assert.deepEqual(readRes.msg.result?.contents, [{ uri, mimeType: "text/markdown", text: expectedText }]);
  }

  const readSkillRes = await rpcMcp("/v2/mcp", "resources/read", { uri: "camelrun://skills/ops/deploy-check" });
  assert.equal(readSkillRes.status, 200);
  assert.deepEqual(readSkillRes.msg.result?.contents, [{
    uri: "camelrun://skills/ops/deploy-check",
    mimeType: "text/markdown",
    text: "# Deploy Check\nAlways verify typecheck and tests.\n",
  }]);

  const missingDocRes = await rpcMcp("/v2/mcp", "resources/read", { uri: "camelrun://docs/does-not-exist" });
  assert.equal(missingDocRes.status, 200);
  assert.equal(missingDocRes.msg.error?.code, -32002);

  const unknownUriRes = await rpcMcp("/v2/mcp", "resources/read", { uri: "camelrun://other/missing" });
  assert.equal(unknownUriRes.status, 200);
  assert.equal(unknownUriRes.msg.error?.code, -32602);

  const templatesRes = await rpcMcp("/v2/mcp", "resources/templates/list");
  assert.equal(templatesRes.status, 200);
  const templateUris = new Set(
    ((templatesRes.msg.result?.resourceTemplates ?? []) as Array<{ uriTemplate: string }>).map((x) => x.uriTemplate),
  );
  assert.ok(templateUris.has("camelrun://docs/{topic}"));
  assert.ok(templateUris.has("camelrun://skills/{+slug}"));

  const promptsRes = await rpcMcp("/v2/mcp", "prompts/list");
  assert.equal(promptsRes.status, 200);
  assert.deepEqual(promptsRes.msg.result?.prompts, []);

  const missingPromptRes = await rpcMcp("/v2/mcp", "prompts/get", { name: "does-not-exist" });
  assert.equal(missingPromptRes.status, 200);
  assert.equal(missingPromptRes.msg.error?.code, -32602);

  const logRes = await rpcMcp("/v2/mcp", "logging/setLevel", { level: "info" });
  assert.equal(logRes.status, 200);
  assert.deepEqual(logRes.msg.result, {});

  const pingRes = await rpcMcp("/v2/mcp", "ping");
  assert.equal(pingRes.status, 200);
  assert.deepEqual(pingRes.msg.result, {});

  const completeRes = await rpcMcp("/v2/mcp", "completion/complete", {
    ref: { type: "ref/resource", uri: "camelrun://docs/{topic}" },
    argument: { name: "topic", value: "ov" },
  });
  assert.equal(completeRes.status, 200);
  assert.deepEqual(completeRes.msg.result?.completion?.values, ["overview"]);

  // Definitions (including secret redaction of mcpServers[].headers & tools[].headers)
  const upsertDef = await callTenantTool("upsert_definition", {
    slug: "support-bot",
    model: "openai/gpt-4o-mini",
    instructions: "SECRET_SYSTEM_PROMPT_DO_NOT_LEAK",
    builtins: ["human"],
    mcpServers: [
      {
        name: "internal-crm",
        url: "https://crm.example.com/mcp",
        headers: { Authorization: "Bearer SUPER_SECRET_MCP_TOKEN", "X-Api-Key": "sk-secret-123" },
      },
    ],
    tools: [
      {
        name: "notify_webhook",
        description: "Send notification",
        url: "https://hooks.example.com/notify",
        headers: { "X-Webhook-Secret": "whsec_top_secret" },
      },
    ],
  });
  assert.equal(upsertDef.isError, false);
  assert.equal(upsertDef.json().slug, "support-bot");
  assert.equal(upsertDef.json().config.mcpServers[0].headers.Authorization, "***");
  assert.equal(upsertDef.json().config.tools[0].headers["X-Webhook-Secret"], "***");

  const listDefs = await callTenantTool("list_definitions", {});
  assert.equal(listDefs.isError, false);
  assert.equal(listDefs.json().definitions.length, 1);
  assert.ok(!listDefs.rawText.includes("SUPER_SECRET_MCP_TOKEN"), "list_definitions leaked MCP header secret");
  assert.ok(!listDefs.rawText.includes("whsec_top_secret"), "list_definitions leaked tool header secret");
  assert.equal(listDefs.json().definitions[0].config.mcpServers[0].headers.Authorization, "***");

  const gotDef = await callTenantTool("get_definition", { idOrSlug: "support-bot" });
  assert.equal(gotDef.isError, false);
  assert.equal(gotDef.json().slug, "support-bot");
  assert.ok(!gotDef.rawText.includes("SUPER_SECRET_MCP_TOKEN"), "get_definition leaked MCP header secret");
  assert.equal(gotDef.json().config.mcpServers[0].headers["X-Api-Key"], "***");

  // Create + delete a temporary definition
  const tempDef = await callTenantTool("upsert_definition", { slug: "temp-def", model: "openai/gpt-4o-mini" });
  assert.equal(tempDef.isError, false);
  const delDef = await callTenantTool("delete_definition", { idOrSlug: "temp-def" });
  assert.equal(delDef.isError, false);
  assert.equal(delDef.json().deleted, true);

  // Upsert agent with schema fields that were previously stripped (queue, dreaming, compactThresholdTokens, skills, tools, mcpServers)
  const upsertedAgent = await callTenantTool("upsert_agent", {
    key: "mcp-agent-1",
    definition: "support-bot",
    queue: { mode: "batch", windowMs: 250 },
    dreaming: { enabled: true, idleSeconds: 1800 },
    compactThresholdTokens: 64000,
    skills: ["ops/*"],
  });
  assert.equal(upsertedAgent.isError, false);
  const agent1 = upsertedAgent.json() as { id: string; key: string; agentToken?: string };
  assert.equal(agent1.key, "mcp-agent-1");
  assert.equal(agent1.agentToken, undefined, "agentToken must not be exposed by MCP upsert_agent");

  const listedAgents = await callTenantTool("list_agents", { limit: 10, prefix: "mcp-" });
  assert.equal(listedAgents.isError, false);
  assert.ok(
    (listedAgents.json().agents as Array<{ key: string }>).some((a) => a.key === "mcp-agent-1"),
  );
  assert.equal(listedAgents.json().total, 1);
  // The MCP rows are the TenantDO's paged rows (V2-L19), preserving failures24h summary alongside bounded agents.
  assert.equal(listedAgents.json().agents[0].failedRuns24h, 0);
  assert.deepEqual(listedAgents.json().failures24h, { runs: 0, agents: 0 });

  const defAgents = await callTenantTool("definition_agents", { definitionId: "support-bot" });
  assert.equal(defAgents.isError, false);
  assert.equal(defAgents.json().definitionId, "support-bot");
  assert.deepEqual(defAgents.json().failures24h, { runs: 0, agents: 0 });
  assert.equal(defAgents.json().agents.length, 1);
  assert.equal(defAgents.json().agents[0].key, "mcp-agent-1");
  assert.equal(defAgents.json().agents[0].failedRuns24h, 0);

  const gotAgent = await callTenantTool("get_agent", { agent: "mcp-agent-1" });
  assert.equal(gotAgent.isError, false);
  const gotAgentData = gotAgent.json();
  assert.equal(gotAgentData.id, agent1.id);
  assert.equal(gotAgentData.model, "openai/gpt-4o-mini", "the agent inherits the definition's model");
  assert.equal(gotAgentData.key, "mcp-agent-1");
  assert.deepEqual(gotAgentData.queue, { mode: "batch", windowMs: 250 });
  assert.deepEqual(gotAgentData.dreaming, { enabled: true, idleSeconds: 1800 });
  assert.equal(gotAgentData.compactThresholdTokens, 64000);
  assert.deepEqual(gotAgentData.skills, ["ops/*"]);
  assert.ok(!gotAgent.rawText.includes("SUPER_SECRET_MCP_TOKEN"), "get_agent leaked MCP header secret");
  assert.ok(!gotAgent.rawText.includes("whsec_top_secret"), "get_agent leaked tool header secret");
  assert.equal(gotAgentData.mcpServers[0].headers.Authorization, "***");

  // configure_agent patches specific fields cleanly without clearing history/other config
  const configured = await callTenantTool("configure_agent", {
    agent: "mcp-agent-1",
    spendLimitUsd: 25,
    compactThresholdTokens: 96000,
    instructions: "Updated instructions for mcp-agent-1",
  });
  assert.equal(configured.isError, false);
  assert.equal(configured.json().spendLimitUsd, 25);
  assert.equal(configured.json().compactThresholdTokens, 96000);
  assert.equal(configured.json().instructions, "Updated instructions for mcp-agent-1");
  assert.ok(!configured.rawText.includes("SUPER_SECRET_MCP_TOKEN"), "configure_agent leaked MCP secret");

  // Clean up test skill after verifying
  const delSkill = await callTenantTool("delete_skill", { slug: "ops/deploy-check" });
  assert.equal(delSkill.isError, false);
  assert.equal(delSkill.json().deleted, true);

  // send_message completing a normal turn (also exercises SSE streaming when progressToken provided)
  const msg1 = await callTenantTool(
    "send_message",
    { agent: "mcp-agent-1", message: "Hello from tenant MCP" },
    "prog-tenant-1",
  );
  assert.equal(msg1.isError, false);
  assert.match(msg1.contentType, /text\/event-stream/);
  assert.equal(msg1.json().status, "completed");
  assert.equal(msg1.json().text, "Reply: Hello from tenant MCP");

  // send_message with wait: false + get_run (by runId and by requestId + wait: true)
  const asyncReqId = "req_async_get_run_1";
  const asyncStart = await callTenantTool("send_message", {
    agent: "mcp-agent-1",
    message: "SLOW_TURN check async run",
    requestId: asyncReqId,
    wait: false,
  });
  assert.equal(asyncStart.isError, false);
  const asyncRunId = asyncStart.json().runId as string;
  assert.ok(asyncRunId.startsWith("run_"));

  const gotRun = await callTenantTool("get_run", {
    agent: "mcp-agent-1",
    runId: asyncRunId,
    wait: true,
  });
  assert.equal(gotRun.isError, false);
  assert.equal(gotRun.json().status, "completed");
  assert.equal(gotRun.json().text, "Reply: SLOW_TURN check async run");

  const gotRunByReqId = await callTenantTool("get_run", {
    agent: "mcp-agent-1",
    requestId: asyncReqId,
  });
  assert.equal(gotRunByReqId.isError, false);
  assert.equal(gotRunByReqId.json().runId, asyncRunId);
  assert.equal(gotRunByReqId.json().taskId, `run:mcp-agent-1:${asyncRunId}`);
  assert.equal(typeof gotRunByReqId.json().cursor, "number");

  // Capped wait: a turn longer than waitSeconds answers status running (not an error) with where to poll next.
  const held = await callTenantTool("send_message", { agent: "mcp-agent-1", message: "HOLD_TURN capped wait", waitSeconds: 1 });
  assert.equal(held.isError, false, held.rawText);
  const heldJson = held.json() as { status: string; runId: string; taskId: string; cursor: number; nextPollSeconds: number; hint: string };
  assert.ok(heldJson.status === "running" || heldJson.status === "queued", held.rawText);
  assert.equal(heldJson.taskId, `run:mcp-agent-1:${heldJson.runId}`);
  assert.equal(typeof heldJson.cursor, "number");
  assert.equal(heldJson.nextPollSeconds, 0);
  assert.match(heldJson.hint, /task_status/);
  const overCap = await callTenantTool("get_run", { agent: "mcp-agent-1", runId: heldJson.runId, waitSeconds: 46 });
  assert.equal(overCap.isError, true, "waitSeconds above 45 is rejected");

  // task_status resumes from the cursor: only newer events, then nothing new from the returned cursor.
  const polled = await callTenantTool("task_status", { taskId: heldJson.taskId, cursor: heldJson.cursor, waitSeconds: 30 });
  assert.equal(polled.isError, false, polled.rawText);
  const polledJson = polled.json() as { status: string; text: string; cursor: number; newEvents: Array<{ seq: number; type: string }> };
  assert.equal(polledJson.status, "completed");
  assert.equal(polledJson.text, "Reply: HOLD_TURN capped wait");
  assert.ok(polledJson.newEvents.every((e) => e.seq > heldJson.cursor), JSON.stringify(polledJson.newEvents));
  assert.ok(polledJson.newEvents.some((e) => e.type === "run_completed"), JSON.stringify(polledJson.newEvents));
  assert.ok(polledJson.cursor > heldJson.cursor);
  const repoll = await callTenantTool("task_status", { taskId: heldJson.taskId, cursor: polledJson.cursor, waitSeconds: 0 });
  assert.deepEqual(repoll.json().newEvents, []);
  assert.equal(repoll.json().cursor, polledJson.cursor);
  const badTask = await callTenantTool("task_status", { taskId: "mcp-agent-1/run_x" });
  assert.equal(badTask.isError, true);
  assert.match(badTask.rawText, /invalid_task_id/);
  const swarmTask = await callTenantTool("task_status", { taskId: "swarm:swm_123" });
  assert.equal(swarmTask.isError, true);
  assert.match(swarmTask.rawText, /swarm_not_found/);

  // get_history
  const hist = await callTenantTool("get_history", { agent: "mcp-agent-1", limit: 10 });
  assert.equal(hist.isError, false);
  assert.ok(hist.json().messages.length >= 2);

  // fork_agent (must NOT expose agentToken, copies history)
  const forked = await callTenantTool("fork_agent", {
    agent: "mcp-agent-1",
    newKey: "mcp-agent-fork",
    forkRepo: false,
  });
  assert.equal(forked.isError, false);
  const forkedData = forked.json() as { id: string; key: string; agentToken?: string; forkedFrom: { agentId: string } };
  assert.equal(forkedData.key, "mcp-agent-fork");
  assert.equal(forkedData.agentToken, undefined, "fork_agent must not leak agentToken");
  assert.equal(forkedData.forkedFrom.agentId, agent1.id);

  // list_agents pagination across multiple agents
  const page1Agents = await callTenantTool("list_agents", { limit: 1 });
  assert.equal(page1Agents.isError, false);
  assert.equal(page1Agents.json().agents.length, 1);
  assert.equal(page1Agents.json().total, 2);
  assert.ok(page1Agents.json().nextCursor, "Expected nextCursor for list_agents page 1");
  const page2Agents = await callTenantTool("list_agents", {
    limit: 1,
    cursor: page1Agents.json().nextCursor,
  });
  assert.equal(page2Agents.isError, false);
  assert.equal(page2Agents.json().agents.length, 1);
  assert.notEqual(page2Agents.json().agents[0].id, page1Agents.json().agents[0].id);

  // Schedules CRUD: add_schedule (cron, one-shot runAt, upsert by id), list_schedules, delete_schedule
  const addedCron = await callTenantTool("add_schedule", {
    agent: "mcp-agent-1",
    id: "daily-standup",
    cron: "0 9 * * 1-5",
    timeZone: "America/Chicago",
    prompt: "Summarize yesterday's work",
  });
  assert.equal(addedCron.isError, false);
  assert.equal(addedCron.json().id, "daily-standup");
  assert.equal(addedCron.json().cronExpr, "0 9 * * 1-5");
  assert.equal(addedCron.json().timeZone, "America/Chicago");

  const invalidTimeZone = await callTenantTool("add_schedule", {
    agent: "mcp-agent-1",
    cron: "0 9 * * 1-5",
    timeZone: "Not/A_Timezone",
    prompt: "Invalid timezone must not create a schedule",
  });
  assert.equal(invalidTimeZone.isError, true);

  const aliasTimeZone = await callTenantTool("add_schedule", {
    agent: "mcp-agent-1",
    id: "daily-standup",
    cron: "0 9 * * 1-5",
    timezone: "America/Chicago",
    prompt: "Summarize yesterday's work",
  });
  assert.equal(aliasTimeZone.isError, false);
  assert.equal(aliasTimeZone.json().timeZone, "America/Chicago");

  const addedOneShot = await callTenantTool("add_schedule", {
    agent: "mcp-agent-1",
    runAt: new Date(Date.now() + 3600_000).toISOString(),
    prompt: "One-shot reminder",
    enabled: true,
  });
  assert.equal(addedOneShot.isError, false);
  assert.ok(addedOneShot.json().id.startsWith("sch_"));

  const listedScheds = await callTenantTool("list_schedules", { agent: "mcp-agent-1" });
  assert.equal(listedScheds.isError, false);
  assert.equal(listedScheds.json().schedules.length, 2);
  assert.equal(listedScheds.json().schedules.find((s: { id: string }) => s.id === "daily-standup").timeZone, "America/Chicago");

  const deletedSched = await callTenantTool("delete_schedule", {
    agent: "mcp-agent-1",
    scheduleId: "daily-standup",
  });
  assert.equal(deletedSched.isError, false);
  assert.equal(deletedSched.json().deleted, true);

  const listedSchedsAfter = await callTenantTool("list_schedules", { agent: "mcp-agent-1" });
  assert.equal(listedSchedsAfter.json().schedules.length, 1);

  // send_message hitting input_required -> list_inputs -> answer_input (v2 params & v1 alias params!)
  const paused = await callTenantTool("send_message", {
    agent: "mcp-agent-1",
    message: "Please deploy NEEDS_INPUT",
  });
  assert.equal(paused.isError, false);
  const pausedData = paused.json() as {
    status: string;
    inputs: Array<{ id: string; kind: string; prompt: { question: string } }>;
  };
  assert.equal(pausedData.status, "input_required");
  assert.equal(pausedData.inputs.length, 1);
  assert.equal(pausedData.inputs[0]!.kind, "question");

  const listedInputs = await callTenantTool("list_inputs", { agent: "mcp-agent-1" });
  assert.equal(listedInputs.isError, false);
  assert.equal(listedInputs.json().inputs.length, 1);
  assert.equal(listedInputs.json().inputs[0].id, pausedData.inputs[0]!.id);

  // Test answer_input with v1/alias params (`id` + `value`)
  const resumed = await callTenantTool("answer_input", {
    agent: "mcp-agent-1",
    id: pausedData.inputs[0]!.id,
    value: "staging",
  });
  assert.equal(resumed.isError, false);
  assert.equal(resumed.json().status, "completed");
  assert.match(resumed.json().text, /Confirmed after input:.*staging/);

  // abort_agent
  const aborted = await callTenantTool("abort_agent", { agent: "mcp-agent-1" });
  assert.equal(aborted.isError, false);
  assert.equal(aborted.json().aborted, true);

  // ---- C. CamelFS repo tools via `/v2/mcp` ----

  const createRepoRes = await worker.fetch(`${origin}/v2/repos`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenant.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "mcp-repo-alpha" }),
  });
  assert.equal(createRepoRes.status, 201);
  const createdRepo = (await createRepoRes.json()) as { repoId: string };

  // Create two more repos to verify list_repos pagination (limit, cursor, prefix, total)
  for (const name of ["mcp-repo-beta", "other-repo-gamma"]) {
    const r = await worker.fetch(`${origin}/v2/repos`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tenant.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name }),
    });
    assert.equal(r.status, 201);
  }

  const reposPage1 = await callTenantTool("list_repos", { limit: 2 });
  assert.equal(reposPage1.isError, false);
  assert.equal(reposPage1.json().repos.length, 2);
  assert.equal(reposPage1.json().total, 3);
  assert.equal(reposPage1.json().nextCursor, "2");

  const reposPage2 = await callTenantTool("list_repos", { limit: 2, cursor: reposPage1.json().nextCursor });
  assert.equal(reposPage2.isError, false);
  assert.equal(reposPage2.json().repos.length, 1);
  assert.equal(reposPage2.json().nextCursor, undefined);

  const reposPrefixed = await callTenantTool("list_repos", { prefix: "mcp-repo-" });
  assert.equal(reposPrefixed.isError, false);
  assert.equal(reposPrefixed.json().total, 2);
  assert.ok(
    (reposPrefixed.json().repos as Array<{ repoId: string }>).some(
      (r) => r.repoId === createdRepo.repoId,
    ),
  );

  const writeRes = await callTenantTool("write_file", {
    repoId: createdRepo.repoId,
    path: "docs/readme.md",
    content: "CamelRun v2 Hosted MCP\nSupports CamelFS repos cleanly.\n",
    message: "add readme",
  });
  assert.equal(writeRes.isError, false);
  assert.deepEqual(writeRes.json().changed, ["docs/readme.md"]);

  const filesList = await callTenantTool("list_files", { repoId: createdRepo.repoId });
  assert.equal(filesList.isError, false);
  assert.equal(filesList.json().entries[0].path, "docs/readme.md");

  const readFileRes = await callTenantTool("read_file", {
    repoId: createdRepo.repoId,
    path: "docs/readme.md",
  });
  assert.equal(readFileRes.isError, false);
  assert.match(readFileRes.json().content, /Supports CamelFS repos cleanly/);

  const grepRes = await callTenantTool("grep_files", {
    repoId: createdRepo.repoId,
    pattern: "CamelFS",
  });
  assert.equal(grepRes.isError, false);
  assert.equal(grepRes.json().matches.length, 1);
  assert.equal(grepRes.json().matches[0].path, "docs/readme.md");

  // ---- C2. R5 Security: Scoped API keys retain and enforce scopes across Tenant MCP tools ----
  const mintScopedKey = async (name: string, scopes: string[]) => {
    const res = await worker.fetch(`${origin}/v2/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tenant.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name, scopes }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { token: string }).token;
  };

  const callWithToken = async (token: string, name: string, args: Record<string, unknown>) => {
    const res = await postMcp(
      "/v2/mcp",
      { jsonrpc: "2.0", id: 900 + Math.floor(Math.random() * 10000), method: "tools/call", params: { name, arguments: args } },
      token,
    );
    assert.equal(res.status, 200);
    const parsed = await readMcpResponse(res);
    return {
      isError: Boolean(parsed.resultMsg?.result?.isError),
      text: parsed.resultMsg?.result?.content?.[0]?.text ?? "",
    };
  };

  const agentsOnlyKey = await mintScopedKey("mcp-agents-only", ["agents"]);
  // Permitted with scopes: ["agents"]
  assert.equal((await callWithToken(agentsOnlyKey, "whoami", {})).isError, false);
  assert.equal((await callWithToken(agentsOnlyKey, "list_agents", {})).isError, false);
  assert.equal((await callWithToken(agentsOnlyKey, "get_agent", { agent: agent1.id })).isError, false);
  // Forbidden with scopes: ["agents"]
  for (const [toolName, toolArgs] of [
    ["get_billing", {}],
    ["list_repos", {}],
    ["read_file", { repoId: createdRepo.repoId, path: "docs/readme.md" }],
    ["write_file", { repoId: createdRepo.repoId, path: "docs/hacked.md", content: "pwned" }],
    ["upsert_definition", { slug: "blocked-def", model: "openai/gpt-4o-mini" }],
    ["upsert_skill", { slug: "blocked-skill", markdown: "# no" }],
  ] as const) {
    const out = await callWithToken(agentsOnlyKey, toolName, toolArgs as Record<string, unknown>);
    assert.equal(out.isError, true, `scopes:["agents"] MUST be denied on ${toolName}`);
    assert.match(out.text, /forbidden|Missing required scope/i, `${toolName}: ${out.text}`);
  }

  const mcpOnlyKey = await mintScopedKey("mcp-only", ["mcp"]);
  assert.equal((await callWithToken(mcpOnlyKey, "whoami", {})).isError, false);
  assert.equal((await callWithToken(mcpOnlyKey, "list_models", {})).isError, false);
  assert.equal((await callWithToken(mcpOnlyKey, "read_docs", {})).isError, false);
  const mcpOnlyResources = await rpcMcp("/v2/mcp", "resources/list", {}, mcpOnlyKey);
  assert.equal(mcpOnlyResources.status, 200);
  assert.ok(
    !(mcpOnlyResources.msg.result?.resources as Array<{ uri: string }>).some((r) => r.uri.startsWith("camelrun://skills/")),
    "scopes:[mcp] must not expose tenant skill resources",
  );
  const mcpOnlySkillRead = await rpcMcp("/v2/mcp", "resources/read", { uri: "camelrun://skills/ops/deploy-check" }, mcpOnlyKey);
  assert.equal(mcpOnlySkillRead.status, 200);
  assert.equal(mcpOnlySkillRead.msg.error?.code, -32602);
  for (const [toolName, toolArgs] of [
    ["list_agents", {}],
    ["get_billing", {}],
    ["write_file", { repoId: createdRepo.repoId, path: "docs/hacked2.md", content: "pwned" }],
  ] as const) {
    const out = await callWithToken(mcpOnlyKey, toolName, toolArgs as Record<string, unknown>);
    assert.equal(out.isError, true, `scopes:["mcp"] MUST be denied on ${toolName}`);
    assert.match(out.text, /forbidden|Missing required scope/i, `${toolName}: ${out.text}`);
  }

  const billingOnlyKey = await mintScopedKey("billing-only", ["billing:read"]);
  const billingGate = await postMcp("/v2/mcp", { jsonrpc: "2.0", id: 999, method: "tools/list" }, billingOnlyKey);
  assert.equal(billingGate.status, 403, "billing:read-only key must be denied at /v2/mcp gate");

  // task_status handles are scoped to the caller's tenant and the named agent, and need agent:read.
  assert.equal((await callWithToken(agentsOnlyKey, "task_status", { taskId: heldJson.taskId, waitSeconds: 0 })).isError, false);
  const mcpOnlyTask = await callWithToken(mcpOnlyKey, "task_status", { taskId: heldJson.taskId, waitSeconds: 0 });
  assert.equal(mcpOnlyTask.isError, true, 'scopes:["mcp"] MUST be denied on task_status');
  assert.match(mcpOnlyTask.text, /forbidden|Missing required scope/i);
  assert.equal((await callTenantTool("upsert_agent", { key: "mcp-isolation-probe", instructions: "probe" })).isError, false);
  const otherAgentsRun = await callTenantTool("task_status", { taskId: `run:mcp-isolation-probe:${heldJson.runId}`, waitSeconds: 0 });
  assert.equal(otherAgentsRun.isError, true, "another agent's run is not reachable through this agent's handle");
  assert.match(otherAgentsRun.rawText, /run_not_found/);
  const tenantB = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "mcp-test-tenant-b", initialCreditsUsd: 1 });
  for (const foreignTaskId of [heldJson.taskId, `run:${agent1.id}:${heldJson.runId}`]) {
    const foreign = await callWithToken(tenantB.apiKey, "task_status", { taskId: foreignTaskId, waitSeconds: 0 });
    assert.equal(foreign.isError, true, `tenant B must not read tenant A's task ${foreignTaskId}`);
    assert.match(foreign.text, /agent_not_found/);
    assert.doesNotMatch(foreign.text, /HOLD_TURN/);
  }

  // ---- D. Per-Agent Hosted MCP (`/v2/agents/:idOrKey/mcp`) ----

  // Create a second agent via REST so we have its scoped `agt_tok_*` token
  const putAgent2 = await worker.fetch(`${origin}/v2/agents/per-agent-demo`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${tenant.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      instructions: "TOP_SECRET_INSTRUCTIONS_NEVER_SHOWN",
      builtins: ["human"],
    }),
  });
  assert.equal(putAgent2.status, 201);
  const agent2 = (await putAgent2.json()) as { id: string; key: string; agentToken: string };
  assert.ok(agent2.agentToken.startsWith("agt_tok_"));

  // REST GET /v2/agents/:key must not return MCP/webhook-tool header secrets to a tenant key or a
  // browser-facing agent token (agent tokens carry agent:read).
  const putSecretAgent = await worker.fetch(`${origin}/v2/agents/rest-secret-agent`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${tenant.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      instructions: "rest redaction check",
      mcpServers: [
        {
          name: "internal-crm",
          url: "https://crm.example.com/mcp?api_key=URL_SECRET_KEY&region=us",
          headers: { Authorization: "Bearer SUPER_SECRET_MCP_TOKEN", "X-Api-Key": "sk-secret-123" },
        },
      ],
      tools: [
        {
          name: "notify_webhook",
          description: "Send notification",
          url: "https://hooks.example.com/notify?token=URL_TOOL_TOKEN",
          headers: { "X-Webhook-Secret": "whsec_top_secret" },
        },
      ],
    }),
  });
  assert.equal(putSecretAgent.status, 201);
  const secretAgent = (await putSecretAgent.json()) as { key: string; agentToken: string };
  for (const bearer of [tenant.apiKey, secretAgent.agentToken]) {
    const res = await worker.fetch(`${origin}/v2/agents/${secretAgent.key}`, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    for (const secret of ["SUPER_SECRET_MCP_TOKEN", "sk-secret-123", "whsec_top_secret", "URL_SECRET_KEY", "URL_TOOL_TOKEN"]) {
      assert.ok(!raw.includes(secret), `GET /v2/agents/:key leaked ${secret}`);
    }
    const state = JSON.parse(raw);
    assert.equal(state.mcpServers[0].url, "https://crm.example.com/mcp?api_key=***&region=us");
    assert.deepEqual(state.mcpServers[0].headers, { Authorization: "***", "X-Api-Key": "***" });
    assert.equal(state.tools[0].url, "https://hooks.example.com/notify?token=***");
    assert.deepEqual(state.tools[0].headers, { "X-Webhook-Secret": "***" });
  }

  // Scoped agent token is rejected on tenant `/v2/mcp` with 403
  const forbiddenOnTenant = await postMcp(
    "/v2/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    agent2.agentToken,
  );
  assert.equal(forbiddenOnTenant.status, 403);

  // Scoped agent token for agent2 is rejected on agent1's `/mcp` with 403
  const wrongAgent = await postMcp(
    `/v2/agents/${agent1.id}/mcp`,
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    agent2.agentToken,
  );
  assert.equal(wrongAgent.status, 403);

  // 405 on GET for authenticated per-agent MCP
  const agentGet = await worker.fetch(`${origin}/v2/agents/${agent2.key}/mcp`, {
    method: "GET",
    headers: { Authorization: `Bearer ${agent2.agentToken}` },
  });
  assert.equal(agentGet.status, 405);
  assert.equal(agentGet.headers.get("allow"), "POST");

  // Per-agent initialize + tools/list + message with scoped `agt_tok_*` token
  const agentInitRes = await postMcp(
    `/v2/agents/${agent2.key}/mcp`,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "agent-client", version: "1.0.0" },
      },
    },
    agent2.agentToken,
  );
  assert.equal(agentInitRes.status, 200);
  const agentInitParsed = await readMcpResponse(agentInitRes);
  assert.ok(agentInitParsed.resultMsg?.result?.capabilities?.resources, "per-agent initialize advertises resources");
  assert.ok(agentInitParsed.resultMsg?.result?.capabilities?.prompts, "per-agent initialize advertises prompts");
  assert.ok(agentInitParsed.resultMsg?.result?.capabilities?.logging, "per-agent initialize advertises logging");
  assert.ok(agentInitParsed.resultMsg?.result?.capabilities?.completions, "per-agent initialize advertises completions");
  const sessionNoElicit = agentInitRes.headers.get("mcp-session-id");
  assert.ok(sessionNoElicit && sessionNoElicit.endsWith("."), `unexpected session: ${sessionNoElicit}`);

  const agentResources = await rpcMcp(`/v2/agents/${agent2.key}/mcp`, "resources/list", {}, agent2.agentToken);
  assert.equal(agentResources.status, 200);
  const agentResourceList = agentResources.msg.result?.resources as Array<{ uri: string; mimeType?: string }>;
  assert.ok(agentResourceList.some((r) => r.uri === "camelrun://docs/index"));
  assert.ok(agentResourceList.some((r) => r.uri === "camelrun://docs/overview"));
  assert.ok(!JSON.stringify(agentResourceList).includes("TOP_SECRET_INSTRUCTIONS_NEVER_SHOWN"));

  const agentReadOverview = await rpcMcp(
    `/v2/agents/${agent2.key}/mcp`,
    "resources/read",
    { uri: "camelrun://docs/overview" },
    agent2.agentToken,
  );
  assert.equal(agentReadOverview.status, 200);
  assert.match(agentReadOverview.msg.result?.contents?.[0]?.text ?? "", /azure\/gpt-6-luna/);
  assert.match(agentReadOverview.msg.result?.contents?.[0]?.text ?? "", /\$1 in starter credit/);

  const agentMissingDoc = await rpcMcp(
    `/v2/agents/${agent2.key}/mcp`,
    "resources/read",
    { uri: "camelrun://docs/does-not-exist" },
    agent2.agentToken,
  );
  assert.equal(agentMissingDoc.status, 200);
  assert.equal(agentMissingDoc.msg.error?.code, -32002);

  const agentTemplates = await rpcMcp(`/v2/agents/${agent2.key}/mcp`, "resources/templates/list", {}, agent2.agentToken);
  assert.equal(agentTemplates.status, 200);
  assert.deepEqual(
    ((agentTemplates.msg.result?.resourceTemplates ?? []) as Array<{ uriTemplate: string }>).map((x) => x.uriTemplate),
    ["camelrun://docs/{topic}"],
  );
  const agentPrompts = await rpcMcp(`/v2/agents/${agent2.key}/mcp`, "prompts/list", {}, agent2.agentToken);
  assert.equal(agentPrompts.status, 200);
  assert.deepEqual(agentPrompts.msg.result?.prompts, []);
  assert.deepEqual((await rpcMcp(`/v2/agents/${agent2.key}/mcp`, "logging/setLevel", { level: "warning" }, agent2.agentToken)).msg.result, {});
  assert.deepEqual((await rpcMcp(`/v2/agents/${agent2.key}/mcp`, "ping", {}, agent2.agentToken)).msg.result, {});
  assert.deepEqual(
    (await rpcMcp(
      `/v2/agents/${agent2.key}/mcp`,
      "completion/complete",
      { ref: { type: "ref/resource", uri: "camelrun://docs/{topic}" }, argument: { name: "topic", value: "ov" } },
      agent2.agentToken,
    )).msg.result?.completion?.values,
    ["overview"],
  );

  const agentToolsRes = await postMcp(
    `/v2/agents/${agent2.key}/mcp`,
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    agent2.agentToken,
  );
  assert.equal(agentToolsRes.status, 200);
  const agentTools = (await readMcpResponse(agentToolsRes)).resultMsg?.result?.tools as Array<{
    name: string;
    description: string;
  }>;
  assert.deepEqual(
    agentTools.map((x) => x.name),
    ["message"],
  );
  assert.ok(!agentTools[0]!.description.includes("TOP_SECRET_INSTRUCTIONS_NEVER_SHOWN"));

  // Call `message` using scoped agent token
  const agentMsg1Res = await postMcp(
    `/v2/agents/${agent2.key}/mcp`,
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "message",
        arguments: { text: "Hi via scoped token" },
        _meta: { progressToken: "pt-agent-1" },
      },
    },
    agent2.agentToken,
    { "Mcp-Session-Id": sessionNoElicit! },
  );
  assert.equal(agentMsg1Res.status, 200);
  const agentMsg1 = await readMcpResponse(agentMsg1Res);
  assert.match(agentMsg1.contentType, /text\/event-stream/);
  assert.equal(agentMsg1.resultMsg?.result?.isError, undefined);
  assert.equal(agentMsg1.resultMsg?.result?.content?.[0]?.text, "Reply: Hi via scoped token");
  assert.equal(agentMsg1.resultMsg?.result?.structuredContent?.status, "completed");

  // Call `message` using tenant key when agent needs input (NO elicitation capability -> structured input_required)
  const reqId = "req_no_elicit_1";
  const agentPausedRes = await postMcp(
    `/v2/agents/${agent2.id}/mcp`,
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "message",
        arguments: { text: "Deploy now NEEDS_INPUT", requestId: reqId },
      },
    },
    tenant.apiKey,
    { "Mcp-Session-Id": sessionNoElicit! },
  );
  assert.equal(agentPausedRes.status, 200);
  const agentPaused = await readMcpResponse(agentPausedRes);
  const sc = agentPaused.resultMsg?.result?.structuredContent as {
    status: string;
    requestId: string;
    inputs: Array<{ id: string }>;
  };
  assert.equal(sc.status, "input_required");
  assert.equal(sc.requestId, reqId);
  assert.equal(sc.inputs.length, 1);

  // Answer via REST, then retry `message` with same requestId -> returns completed reply
  const ansRes = await worker.fetch(`${origin}/v2/agents/${agent2.id}/inputs/${sc.inputs[0]!.id}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenant.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ approved: true, answer: "production", wait: true }),
  });
  assert.equal(ansRes.status, 200);

  const retryRes = await postMcp(
    `/v2/agents/${agent2.id}/mcp`,
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "message",
        arguments: { text: "Deploy now NEEDS_INPUT", requestId: reqId },
      },
    },
    tenant.apiKey,
  );
  assert.equal(retryRes.status, 200);
  const retried = await readMcpResponse(retryRes);
  assert.equal(retried.resultMsg?.result?.structuredContent?.status, "completed");
  assert.match(
    retried.resultMsg?.result?.content?.[0]?.text ?? "",
    /Confirmed after input:.*production/,
  );

  // Per-agent elicitation flow: client declares `capabilities.elicitation.form` -> receives `elicitation/create`, replies with 202, stream completes!
  const elicitInitRes = await postMcp(
    `/v2/agents/${agent2.id}/mcp`,
    {
      jsonrpc: "2.0",
      id: 6,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: { elicitation: { form: {} } },
        clientInfo: { name: "elicit-client", version: "1.0.0" },
      },
    },
    agent2.agentToken,
  );
  assert.equal(elicitInitRes.status, 200);
  const elicitSession = elicitInitRes.headers.get("mcp-session-id");
  assert.ok(elicitSession && elicitSession.endsWith(".f"), `expected .f flag in ${elicitSession}`);

  const elicitStreamRes = await postMcp(
    `/v2/agents/${agent2.id}/mcp`,
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "message",
        arguments: { text: "Deploy again NEEDS_INPUT" },
        _meta: { progressToken: "pt-elicit-1" },
      },
    },
    agent2.agentToken,
    { "Mcp-Session-Id": elicitSession! },
  );
  assert.equal(elicitStreamRes.status, 200);
  assert.ok(elicitStreamRes.body);

  const reader = elicitStreamRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";
  let repliedElicit = false;
  let finalElicitResult: Record<string, any> | undefined;

  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    sseBuf += decoder.decode(chunk.value, { stream: true });
    const parts = sseBuf.split(/\r?\n\r?\n/);
    sseBuf = parts.pop() ?? "";
    for (const part of parts) {
      for (const msg of parseSseJsonMessages(part + "\n\n")) {
        if (msg.method === "elicitation/create" && typeof msg.id === "string" && !repliedElicit) {
          repliedElicit = true;
          assert.ok(msg.id.startsWith("input:"));
          const replyRes = await postMcp(
            `/v2/agents/${agent2.id}/mcp`,
            {
              jsonrpc: "2.0",
              id: msg.id,
              result: { action: "accept", content: { answer: "staging" } },
            },
            agent2.agentToken,
            { "Mcp-Session-Id": elicitSession! },
          );
          assert.equal(replyRes.status, 202);
        } else if (msg.id === 7 && "result" in msg) {
          finalElicitResult = msg.result;
        }
      }
    }
  }
  assert.equal(repliedElicit, true, "Expected server to emit elicitation/create request");
  assert.equal(finalElicitResult?.structuredContent?.status, "completed");
  assert.match(
    finalElicitResult?.content?.[0]?.text ?? "",
    /Confirmed after input:.*staging/,
  );

  // delete_agent via `/v2/mcp`
  const deleted = await callTenantTool("delete_agent", { agent: "mcp-agent-1" });
  assert.equal(deleted.isError, false);
  assert.equal(deleted.json().status, "deleting");
  assert.equal(deleted.json().key, "mcp-agent-1");
  assert.match(deleted.json().statusUrl, /^\/v2\/agents\/agt_[^/]+\/deletion$/);

  const follower = await callTenantTool("upsert_agent", { key: "mcp-default-follower", keyScope: "mcp-keys" });
  assert.equal(follower.isError, false);
  assert.equal(follower.json().model, "camelrun/default");
  const followerState = await callTenantTool("get_agent", { agent: "mcp-default-follower" });
  assert.equal(followerState.json().model, "camelrun/default");
  const followers = await callTenantTool("list_agents", { prefix: "mcp-default-follower" });
  assert.equal(followers.json().agents[0].keyScope, "mcp-keys");

  // ---- E. Protocol version negotiation (no upper bound) & client-compatibility headers ----

  for (const [mcpPath, token] of [
    ["/v2/mcp", tenant.apiKey],
    ["/mcp", tenant.apiKey],
    [`/v2/agents/${agent2.key}/mcp`, agent2.agentToken],
  ] as const) {
    // Known supported versions echo back
    for (const knownVersion of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
      const res = await rpcMcp(mcpPath, "initialize", {
        protocolVersion: knownVersion,
        capabilities: {},
        clientInfo: { name: "compat-client", version: "1.0.0" },
      }, token);
      assert.equal(res.status, 200, `${mcpPath} init ${knownVersion}`);
      assert.equal(res.msg.result?.protocolVersion, knownVersion, `${mcpPath} echo ${knownVersion}`);
    }

    // Future protocol versions succeed and negotiate down to our latest supported version
    for (const futureVersion of ["2026-11-05", "2099-01-01"]) {
      const initFuture = await rpcMcp(mcpPath, "initialize", {
        protocolVersion: futureVersion,
        capabilities: {},
        clientInfo: { name: "future-client", version: "2.0.0" },
      }, token);
      assert.equal(initFuture.status, 200, `${mcpPath} init ${futureVersion}`);
      assert.equal(initFuture.msg.result?.protocolVersion, "2025-11-25", `${mcpPath} future ${futureVersion}`);

      const notified = await postMcp(
        mcpPath,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        token,
        { "MCP-Protocol-Version": futureVersion },
      );
      assert.equal(notified.status, 202, `${mcpPath} notifications/initialized ${futureVersion}`);
      await notified.body?.cancel();

      for (const method of ["tools/list", "resources/list"] as const) {
        const res = await rpcMcp(mcpPath, method, {}, token, { "MCP-Protocol-Version": futureVersion });
        assert.equal(res.status, 200, `${mcpPath} ${method} header ${futureVersion}`);
        assert.equal(res.msg.error, undefined, `${mcpPath} ${method} ${futureVersion}: ${JSON.stringify(res.msg.error)}`);
      }
      const readRes = await rpcMcp(
        mcpPath,
        "resources/read",
        { uri: "camelrun://docs/index" },
        token,
        { "MCP-Protocol-Version": futureVersion },
      );
      assert.equal(readRes.status, 200);
      assert.match(readRes.msg.result?.contents?.[0]?.text ?? "", /CamelRun v2 Documentation Index/);
    }

    // Garbage MCP-Protocol-Version headers deterministically fail with 400 -32000
    for (const badVersion of ["not-a-version", "2026-99-99"]) {
      const badRes = await rpcMcp(mcpPath, "tools/list", {}, token, { "MCP-Protocol-Version": badVersion });
      assert.equal(badRes.status, 400, `${mcpPath} bad version ${badVersion}`);
      assert.equal(badRes.msg.error?.code, -32000);
    }

    // GET and DELETE with a future MCP-Protocol-Version still answer 405 cleanly
    for (const httpMethod of ["GET", "DELETE"] as const) {
      const res = await worker.fetch(`${origin}${mcpPath}`, {
        method: httpMethod,
        headers: { Authorization: `Bearer ${token}`, "MCP-Protocol-Version": "2099-01-01" },
      });
      assert.equal(res.status, 405, `${httpMethod} ${mcpPath}`);
      assert.equal(res.headers.get("allow"), "POST");
    }

    // Accept header relaxation (exact JSON/wildcard ranges, or omitted) on JSON requests & notifications
    for (const acceptHeader of [
      "application/json",
      "application/*",
      "application/json; charset=utf-8; q=0.8",
      "*/*",
      undefined,
    ] as const) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-11-05",
      };
      if (acceptHeader !== undefined) headers.Accept = acceptHeader;

      const listRes = await worker.fetch(`${origin}${mcpPath}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/list", params: {} }),
      });
      assert.equal(listRes.status, 200, `${mcpPath} Accept=${String(acceptHeader)}`);
      const listParsed = await readMcpResponse(listRes);
      assert.ok(Array.isArray(listParsed.resultMsg?.result?.tools));

      const notifRes = await worker.fetch(`${origin}${mcpPath}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      assert.equal(notifRes.status, 202, `${mcpPath} notification Accept=${String(acceptHeader)}`);
      await notifRes.body?.cancel();
    }
  }

  // Unacceptable Accept headers on tools/call still fail with 406 and do NOT execute the tool
  for (const badAccept of [
    "application/json-seq",
    "application/json;q=0",
    "application/json;q=0, */*",
    "application/json-seq, text/event-stream",
    "text/event-stream",
  ]) {
    const rejected = await postMcp(
      "/v2/mcp",
      {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "upsert_agent", arguments: { key: "mcp-accept-rejected" } },
      },
      tenant.apiKey,
      { Accept: badAccept },
    );
    assert.equal(rejected.status, 406, `JSON tools/call Accept=${badAccept}`);
    await rejected.body?.cancel();
  }
  const notCreated = await worker.fetch(`${origin}/v2/agents/mcp-accept-rejected`, {
    headers: { Authorization: `Bearer ${tenant.apiKey}` },
  });
  assert.equal(notCreated.status, 404, "406-rejected tools/call must not execute upsert_agent");
  await notCreated.body?.cancel();

  // Streaming tools/call (progressToken present) accepts text/* and text/event-stream, rejects non-SSE Accept with 406
  for (const goodSseAccept of ["text/*", "text/event-stream"]) {
    const okRes = await postMcp(
      "/v2/mcp",
      {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "read_docs", arguments: {}, _meta: { progressToken: "pt-accept-sse" } },
      },
      tenant.apiKey,
      { Accept: goodSseAccept },
    );
    assert.equal(okRes.status, 200, `SSE tools/call Accept=${goodSseAccept}`);
    const parsed = await readMcpResponse(okRes);
    assert.match(parsed.contentType, /text\/event-stream/);
    assert.equal(parsed.resultMsg?.result?.isError, undefined);
  }
  for (const badSseAccept of ["application/json-seq", "application/json", "application/json, text/event-stream;q=0"]) {
    const badRes = await postMcp(
      "/v2/mcp",
      {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "read_docs", arguments: {}, _meta: { progressToken: "pt-accept-sse-bad" } },
      },
      tenant.apiKey,
      { Accept: badSseAccept },
    );
    assert.equal(badRes.status, 406, `SSE tools/call Accept=${badSseAccept}`);
    await badRes.body?.cancel();
  }
});

test("v2 ingress routes /mcp, /v2/mcp, /v2/agents/:id/mcp, and protected-resource metadata directly to V2", async (t) => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response("origin", { status: 599 }));
  const v2Seen: string[] = [];
  const v2 = t.mock.fn(async (request: Request) => {
    v2Seen.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({ routedTo: new URL(request.url).pathname });
  });
  const env = { ...CAMELAI_INGRESS, V2: { fetch: v2 } };

  // 1. Bearer cr_live_... on /mcp routes directly to V2 preserving /mcp path (for RFC 9728 metadata alignment)
  const r1 = await ingressWorker.fetch(
    new Request("https://run.camelai.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer cr_live_tnt_0123456789abcdef.secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }),
    env,
  );
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { routedTo: "/mcp" });

  // 2. OPTIONS /mcp routes to V2 at /mcp
  const r2 = await ingressWorker.fetch(
    new Request("https://run.camelai.com/mcp", { method: "OPTIONS" }),
    env,
  );
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), { routedTo: "/mcp" });

  // 3. Unauthenticated POST /mcp routes to V2 at /mcp
  const r3 = await ingressWorker.fetch(
    new Request("https://run.camelai.com/mcp", { method: "POST", body: "{}" }),
    env,
  );
  assert.equal(r3.status, 200);
  assert.deepEqual(await r3.json(), { routedTo: "/mcp" });

  // 4. /v2/mcp, /v2/agents/:id/mcp, and all RFC 9728 / RFC 8414 discovery metadata routes go directly to V2
  for (const path of [
    "/v2/mcp",
    "/v2/agents/helper/mcp",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-protected-resource/v2/mcp",
    "/.well-known/oauth-protected-resource/v2/agents/helper/mcp",
    "/.well-known/oauth-authorization-server",
  ]) {
    const r = await ingressWorker.fetch(new Request(`https://run.camelai.com${path}`), env);
    assert.equal(r.status, 200, path);
    assert.deepEqual(await r.json(), { routedTo: path });
  }

  assert.equal(origin.mock.callCount(), 0);
  assert.equal(v2Seen.length, 10);
});
