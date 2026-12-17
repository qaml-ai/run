// Loaded with hosted MCP. Each tool dispatches a single fixed REST operation through the same
// Worker with the caller's bearer. REST checks scopes and validates the complete input.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { sharedAgentConfigFields } from "./hosted-mcp-agent-config.ts";
import { collectSensitiveStrings, scrubSecretsFromText, SENSITIVE_MCP_META_KEY } from "./lib/sensitive-mcp.ts";
import { v3Routes, type V3Operation } from "./v3-routes.ts";
import { STATUS, UNASSIGNED, UNTITLED_AGENT, V3_SEGMENT } from "./v3/model.ts";

const descriptions: Partial<Record<V3Operation, string>> = {
  create_agent: "Create reusable defaults under an immutable slug. This does not start a run.",
  update_agent: "Rename an agent or change selected defaults for future sessions.",
  replace_agent: "Replace the defaults for future sessions. Omitted settings are cleared.",
  delete_agent: "Delete the agent. Its existing sessions keep their snapshots.",
  create_session: "Snapshot an agent's settings in a new session with its own history. Use idempotencyKey on retries.",
  send_message: "Start a run in a session. This uses account credits and may invoke configured tools.",
  answer_input: "Resume a blocked run with an answer, tool result or approval.",
  list_calls: "List model and tool calls for a run.",
};

function fields(): Partial<Record<V3Operation, z.ZodRawShape>> {
  const text = z.string().optional();
  const num = z.number().optional();
  const flag = z.boolean().optional();
  const any = z.unknown().optional();
  const page = { limit: num, cursor: text };
  const defaults = { name: text, ...sharedAgentConfigFields };
  const run = { prompt: z.string(), wait: flag, idempotencyKey: text, actor: text, spendLimitUsd: num, outputSchema: any, files: any };
  const timestamp = z.union([z.number(), z.string()]).optional();
  const filters = {
    session: text, agent: text.describe("Recorded slug, including earlier agents with the same slug."),
    agentId: text.describe("Exact agent ID."), agentSlug: text.describe("Alias of agent."),
    status: text, model: text, actor: text, userId: text, since: timestamp, until: timestamp, limit: num,
  };
  const detail = { by: text, include: text, responseOffset: num };
  const artifacts = { kind: text, branch: text, base: text, mountPath: text, offset: num, limit: num };
  const context = { summary: text, keepLast: num };
  const cursor = z.union([z.number(), z.literal("latest")]).optional();
  return {
    create_agent: { slug: z.string(), ...defaults },
    replace_agent: defaults,
    update_agent: defaults,
    create_session: {
      key: text, agent: text.describe(`Agent ID or slug. Omit to create one ${UNTITLED_AGENT}.`),
      idempotencyKey: text, ...sharedAgentConfigFields,
    },
    list_sessions: {
      ...page, agent: text.describe(`Agent ID, slug or ${UNASSIGNED}.`),
      state: z.enum(STATUS).optional(), includeSystem: flag,
    },
    delete_session: { keepRepo: flag },
    update_session_model: { model: z.string(), expectedModel: z.string(), keyScope: text.nullable() },
    update_session_spend_limit: { spendLimitUsd: z.number(), expectedSpendLimitUsd: z.number() },
    send_message: run,
    start_run: run,
    get_session_run: detail,
    get_run: detail,
    list_calls: { responseOffset: num },
    list_session_calls: { responseOffset: num },
    get_session_run_artifacts: artifacts,
    get_run_artifacts: artifacts,
    replay_run: { turn: num, atSeq: num, overrides: any, trials: num, budget: any },
    abort_session: { keepQueued: flag, supersedeInputs: flag },
    list_events: { runId: text, after: cursor },
    get_history: { after: num, before: cursor, limit: num },
    import_history: { messages: z.array(z.unknown()).optional(), append: flag, compaction: any },
    compact_session: context,
    reset_context: context,
    fork_session: { key: text, atSeq: num, atCommit: text, forkRepo: flag, instructions: text },
    answer_input: { approved: flag, answer: any, wait: flag, message: text, actor: text },
    create_schedule: { prompt: text, workflow: any, intervalSeconds: num, cron: text, runAt: any, timeZone: text, enabled: flag },
    run_stateless: { input: z.string(), instructions: text, model: text, images: any, tools: any, outputSchema: any },
    list_runs: { ...filters, cursor: text },
    summarize_runs: { ...filters, groupBy: text, days: num },
  };
}

export function createV3McpServer(
  { publicOrigin, rawBearer }: { publicOrigin: string; rawBearer: string | null },
  dispatch: ((request: Request) => Promise<Response>) | undefined,
  sensitiveTools: Set<string>,
  cap: (value: string) => string,
): McpServer {
  const server = new McpServer({ name: "camelrun", title: "camelRun v3", version: "3.0.0" }, {
    instructions: "An agent is reusable configuration. Create a session to snapshot it. Send a prompt with send_message and check get_run. Each tool accepts its v3 REST path parameters and query or JSON body fields as top-level arguments.",
  });
  const schemas = fields();
  const segment = z.string().regex(V3_SEGMENT);
  for (const name of Object.keys(v3Routes) as V3Operation[]) {
    const [method, template] = v3Routes[name];
    const shape = { ...schemas[name] };
    const query = method === "GET" || method === "DELETE";
    if (query) {
      for (const [field, schema] of Object.entries(shape)) {
        if (schema instanceof z.ZodOptional) shape[field] = schema.nullable();
      }
    }
    for (const [, param] of template.matchAll(/:(\w+)/g)) {
      shape[param!] = param === "agent" ? segment.describe("Agent ID or slug")
        : param === "session" ? segment.describe("Session ID or key") : segment;
    }
    const sensitive = !query;
    if (sensitive) sensitiveTools.add(name);
    server.registerTool(name, {
      description: `${descriptions[name] ?? name.replaceAll("_", " ")} (${method} ${template})`,
      inputSchema: z.object(shape).catchall(query ? z.union([z.string(), z.number(), z.boolean(), z.null()]) : z.unknown()),
      annotations: {
        readOnlyHint: method === "GET",
        destructiveHint: method !== "GET" && !/^(create_|send_message|start_run|run_stateless|fork_session)/.test(name),
        openWorldHint: method === "POST",
      },
      ...(sensitive ? { _meta: { [SENSITIVE_MCP_META_KEY]: true } } : {}),
    }, async (args) => {
      if (!dispatch || !rawBearer) throw new Error("Authenticated dispatcher unavailable");
      const body: Record<string, unknown> = { ...args };
      const path = template.replace(/:(\w+)/g, (_, key: string) => {
        const value = body[key];
        delete body[key];
        return encodeURIComponent(String(value));
      });
      const url = new URL(path, publicOrigin);
      const headers = new Headers({ Authorization: `Bearer ${rawBearer}`, "Content-Type": "application/json" });
      if (name === "create_session" && typeof body.idempotencyKey === "string") {
        headers.set("Idempotency-Key", body.idempotencyKey);
        delete body.idempotencyKey;
      }
      if (query) for (const [key, value] of Object.entries(body)) {
        if (value != null) url.searchParams.set(key, String(value));
      }
      const response = await dispatch(new Request(url, { method, headers, body: query ? undefined : JSON.stringify(body) }));
      const data = await response.json<Record<string, unknown>>();
      // A session bearer belongs to the API client and must never enter model context.
      if (name === "create_session" || name === "fork_session") delete data.sessionToken;
      const text = cap(JSON.stringify(data));
      return {
        content: [{ type: "text", text: response.ok ? text : scrubSecretsFromText(text, collectSensitiveStrings(args)) }],
        isError: !response.ok,
      };
    });
  }
  return server;
}
