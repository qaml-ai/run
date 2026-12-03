import { Buffer } from "node:buffer";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { randomId } from "../crypto.ts";
import { imageHeader } from "../lib/image-header.ts";
import { allowsNoHost, urlHostAllowed } from "../lib/network-policy.ts";
import { domainRefusal, urlNotAllowed, webToolsNote } from "../lib/web-tool-policy.ts";
import { signToolCallbackToken, toolCallbackUrl } from "../tool-identity.ts";
import type { AgentConfig } from "../types.ts";
import type { PiAgentHost } from "./agent-engine.ts";
import { executeAsyncWebhookTool, executeClientTool, executeWebSocketTool, type ClientToolInputs, type ParkMarker } from "./custom-tool-parks.ts";
import type { ActiveRunTracker } from "./engine-run-tracker.ts";
import { HumanInputSignal, type HumanInputRequiredEvent } from "./extensions.ts";
import { callWebhookTool, executeWebFetch, executeWebhookTool } from "./tool-guards.ts";
import { resolveSearchPlan, webSearch, type SearchCredentialResolver, type SearchOutcome } from "./web-search.ts";

interface CustomToolsDependencies {
  toolTracker(): ActiveRunTracker | null;
  admitPaidTool(priceUsd?: number): Promise<void>;
  searchCredentials(cfg: AgentConfig): SearchCredentialResolver;
  recordWebSearch(outcome: SearchOutcome, callId: string, tracker: ActiveRunTracker | null): void;
  getOrRehydrateActiveTracker(): ActiveRunTracker | null;
  handleInputRequired(event: HumanInputRequiredEvent): Promise<void>;
  handleInputExpired(inputId: string): Promise<void>;
  handleInputCancelled(inputId: string): void;
}

function formatCustomToolOutput(result: unknown): ToolExecutionResult {
  if (
    result &&
    typeof result === "object" &&
    "content" in result &&
    Array.isArray((result as { content: unknown }).content)
  ) {
    const rawBlocks = (result as { content: Array<Record<string, unknown>> }).content.filter(
      (b): b is Record<string, unknown> => Boolean(b && typeof b === "object"),
    );
    const blocks: Array<TextContent | ImageContent> = [];
    const imageDims: string[] = [];
    for (const b of rawBlocks) {
      if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
        const hdr = imageHeader(Buffer.from(b.data, "base64"));
        if (hdr) imageDims.push(`[image ${hdr.width}×${hdr.height}]`);
        blocks.push({ type: "image", mimeType: b.mimeType, data: b.data });
      } else {
        blocks.push({
          type: "text",
          text: typeof b.text === "string" ? b.text : JSON.stringify(b),
        });
      }
    }
    if (imageDims.length > 0) {
      const firstTextIdx = blocks.findIndex((b) => b.type === "text");
      if (firstTextIdx >= 0) {
        const prev = blocks[firstTextIdx] as TextContent;
        blocks[firstTextIdx] = { type: "text", text: `${prev.text}\n${imageDims.join("\n")}` };
      } else {
        blocks.unshift({ type: "text", text: imageDims.join("\n") });
      }
    }
    return { output: blocks };
  }
  const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
  return {
    output: [{ type: "text", text }],
    structuredOutput: JSON.parse(JSON.stringify(result ?? null)),
  };
}

export function buildCustomAndWebExtension(cfg: AgentConfig, host: PiAgentHost, deps: CustomToolsDependencies): Extension {
  const tools: ToolRegistration[] = [];

  tools.push(
    defineTool({
      name: "web_fetch",
      description: ["Fetch an HTTP/HTTPS URL and return its response text.", webToolsNote(cfg.webTools?.fetch)].filter(Boolean).join(" "),
      parameters: obj(
        {
          url: str({ description: "HTTP or HTTPS URL to fetch" }),
          maxChars: opt(num({ description: "Maximum characters to return (default 16000)" })),
        },
        { open: true },
      ),
      execute: async (args, _api, context) => {
        const { network, webTools } = host.getConfig();
        const fetched = await executeWebFetch(args, {
          signal: context.abortSignal,
          ...(network ? { network } : {}),
          ...(webTools?.fetch ? { webTools: webTools.fetch } : {}),
        });
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify(fetched),
            },
          ],
        };
      },
    }) as ToolRegistration,
  );

  tools.push(
    defineTool({
      name: "web_search",
      description: [
        "Search the web for current information. Returns up to `limit` results (title, url, a snippet or highlight, and the published date when known) and the provider that answered; read a page further with web_fetch.",
        webToolsNote(cfg.webTools?.search),
      ].filter(Boolean).join(" "),
      parameters: obj(
        {
          query: str({ description: "Search query" }),
          limit: opt(num({ description: "Maximum number of results (default 5, at most 10)" })),
        },
        { open: true },
      ),
      execute: async (args, api, context) => {
        // One named provider (the agent's search.provider, else WEB_SEARCH_DEFAULT_PROVIDER, else cloudflare-ceramic),
        // then search.fallback only when the agent lists one. Throws WebSearchError (the model sees its code and
        // message) when the listed providers failed.
        const network = host.getConfig().network;
        // Limited networking with no allowed host: no search can return a result, so none is run (or billed).
        if (network && allowsNoHost(network)) {
          return {
            output: [{ type: "text", text: JSON.stringify({ query: (args as { query?: unknown }).query, results: [], note: "network.allowedHosts is empty: web_search returns no results" }) }],
          };
        }
        // The tool's own lists (`webTools.search`): an allowlist with nothing in common fails every call, unbilled.
        const rules = host.getConfig().webTools?.search;
        if (rules?.allowedDomains?.length === 0) throw urlNotAllowed(domainRefusal(rules, "https://example.invalid/")!);
        const plan = resolveSearchPlan(host.env, host.getConfig().search);
        const tracker = deps.toolTracker();
        const searched = await webSearch(host.env, args, plan, {
          signal: context.abortSignal,
          admitPlatform: price => deps.admitPaidTool(price),
          credentials: deps.searchCredentials(host.getConfig()),
          ...(rules
            ? {
                restrict: {
                  ...(rules.allowedDomains ? { include: rules.allowedDomains } : {}),
                  ...(rules.blockedDomains ? { exclude: rules.blockedDomains } : {}),
                  ...(rules.allowedDomains || rules.blockedDomains ? { keep: (url: string) => domainRefusal(rules, url) === null } : {}),
                  ...(rules.userLocation ? { location: rules.userLocation } : {}),
                },
              }
            : {}),
        });
        deps.recordWebSearch(searched, api.callId, tracker);
        // Results on hosts outside the agent's allowed hosts (or on its blocked hosts) are left out, as in Claude
        // Managed Agents and OpenAI's blocked_domains.
        const outcome = network
          ? { ...searched, results: searched.results.filter((r) => urlHostAllowed(r.url, network)) }
          : searched;
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                query: outcome.query,
                provider: outcome.provider,
                ...(outcome.billing === "tenant" ? { key: "account" } : {}),
                ...(outcome.answeredBy ? { answeredBy: outcome.answeredBy } : {}),
                ...(outcome.fallbackFrom ? { fallbackFrom: outcome.fallbackFrom } : {}),
                ...(outcome.userLocation ? { userLocation: outcome.userLocation } : {}),
                results: outcome.results,
              }),
            },
          ],
        };
      },
    }) as ToolRegistration,
  );

  const getActiveRunId = () => deps.getOrRehydrateActiveTracker()?.runId;
  const parkMarker: ParkMarker = {
    mark: (info) =>
      host.markParked?.(info.taskId, getActiveRunId() ?? "", info.kind, info.until, {
        callId: info.callId,
        ...(info.detail ? { detail: info.detail } : {}),
      }),
    clear: (taskId, answered) => host.clearParked?.(taskId, answered),
  };
  const clientInputs = (
    api: ToolExecutionApi<import("@earendil-works/chord/json").JsonValue, import("@earendil-works/chord/json").JsonValue>,
    context: import("@earendil-works/chord/context").Context,
  ): ClientToolInputs => ({
    onInputRequired: (ev) => deps.handleInputRequired(ev),
    onInputExpired: (inputId) => deps.handleInputExpired(inputId),
    readAnswer: (inputId) => api.readSignal(HumanInputSignal, inputId, context),
    signalKey: (inputId) => HumanInputSignal.key(inputId),
  });
  const cancelClientInput = (inputId: string) => deps.handleInputCancelled(inputId);
  for (const custom of cfg.tools ?? []) {
    const spec = custom;
    tools.push(
      defineTool({
        name: spec.name,
        description: spec.description || `Custom tool ${spec.name}`,
        parameters: (spec.parameters && typeof spec.parameters === "object"
          ? spec.parameters
          : { type: "object", properties: {} }) as Record<string, unknown>,
        ...(spec.deferred ? { deferred: true as const } : {}),
        async execute(args, api, context) {
          const curCfg = host.getConfig();
          const runId = getActiveRunId() ?? `run_${api.conversationId}`;
          let result: unknown;
          const origin = host.runOrigin?.(runId);
          if (spec.url && spec.async) {
            const payload = { callId: api.callId, agentId: curCfg.id, runId, name: spec.name, args: args ?? {}, ...(origin ? { origin } : {}) };
            return executeAsyncWebhookTool({
              name: spec.name,
              api,
              context,
              marker: parkMarker,
              spec,
              mintCallback: async (expiresAtMs) => ({
                url: toolCallbackUrl(host.env, api.callId),
                token: await signToolCallbackToken(host.env, curCfg, { runId, callId: api.callId }, expiresAtMs),
              }),
              post: (callback) =>
                callWebhookTool(
                  spec,
                  { ...payload, callback: { ...callback, method: "POST" } },
                  { env: host.env, tenantId: curCfg.tenantId, agentId: curCfg.id, runId, signal: context.abortSignal },
                ),
              format: formatCustomToolOutput,
            });
          }
          if (spec.url) {
            result = await executeWebhookTool(
              spec,
              {
                callId: api.callId,
                agentId: curCfg.id,
                runId,
                name: spec.name,
                args: args ?? {},
                ...(origin ? { origin } : {}),
              },
              {
                env: host.env,
                tenantId: curCfg.tenantId,
                agentId: curCfg.id,
                runId,
                signal: context.abortSignal,
              },
            );
          } else if (host.hasWebSocketTool(spec.name)) {
            return executeWebSocketTool({
              name: spec.name,
              args: (args ?? {}) as Record<string, unknown>,
              api,
              context,
              marker: parkMarker,
              hasSocket: (n) => host.hasWebSocketTool(n),
              dispatch: (n, a, callId, onSocket) => host.dispatchWebSocketTool(n, a, callId, onSocket),
              format: formatCustomToolOutput,
            });
          } else if (spec.client) {
            return executeClientTool({
              name: spec.name,
              args: (args ?? {}) as Record<string, unknown>,
              api,
              context,
              inputs: clientInputs(api, context),
              newInputId: () => `inp_${randomId("c", 8)}`,
              format: formatCustomToolOutput,
            });
          } else {
            throw new Error(
              `Tool '${spec.name}' has no webhook url and no connected WebSocket client registered it`,
            );
          }

          return formatCustomToolOutput(result);
        },
        async cancel(_args, api) {
          // A client-executed call parked on its input: the input goes with it.
          const inputId = (api.checkpoint as { inputId?: unknown } | undefined)?.inputId;
          if (typeof inputId === "string" && inputId) cancelClientInput(inputId);
        },
      }) as unknown as ToolRegistration,
    );
  }

  tools.push(
    defineTool({
      name: "run_workflow",
      description:
        "Execute a deterministic replay-cached workflow script with `wf.agent`, `wf.parallel`, `wf.bash`, `wf.commit`, `wf.sleep`, `wf.tool`, `wf.step`.",
      parameters: obj(
        {
          code: str({ description: "JavaScript workflow body" }),
          idempotencyKey: opt(str({ description: "Optional idempotency scope key" })),
        },
        { open: true },
      ),
      async execute(args) {
        if (!host.runWorkflow) {
          throw new Error("Workflow execution is not configured on this agent");
        }
        const res = await host.runWorkflow({
          code: args.code,
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        });
        return {
          output: [{ type: "text", text: JSON.stringify(res ?? null) }],
          structuredOutput: JSON.parse(JSON.stringify(res ?? null)),
        };
      },
    }) as unknown as ToolRegistration,
  );

  return defineExtension({
    name: "camelrun-custom-and-web",
    tools,
  });
}
