import type { McpServerConfig, ToolDefinition } from "@camelai/run";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { call } from "./Client.ts";
import * as core from "./core/session.ts";
import type { Providers } from "./Providers.ts";
import { redact, reveal, revealHeaders, type Secret } from "./secret.ts";

export interface SessionProps extends Omit<core.SessionInput, "tools" | "mcpServers"> {
  /** Webhook tools. Header values are secrets: pass `Config.Redacted(...)`. */
  tools?: Array<Omit<ToolDefinition, "headers"> & { headers?: Record<string, Secret> }>;
  /** MCP servers. Header values are secrets: pass `Config.Redacted(...)`. */
  mcpServers?: Array<Omit<McpServerConfig, "headers"> & { headers?: Record<string, Secret> }>;
}

export interface SessionAttributes extends Omit<core.SessionState, "agentToken"> {
  /** The session's scoped token (`agt_tok_...`), when the API key may receive it. */
  agentToken: Redacted.Redacted<string> | undefined;
}

export type Session = Resource<"CamelRun.Session", SessionProps, SessionAttributes, never, Providers>;

/**
 * A durable session: a keyed v2 agent (`PUT /v2/agents/:key`), the Terraform provider's `camelrun_session`.
 *
 * A new `key` replaces it. Without a `definition`, it is exactly what its props say: a field left out goes back to
 * the API's default. Create never adopts an existing key (deploy with `--adopt` to take one over). Destroy waits for
 * camelRun's asynchronous deletion, up to 15 minutes.
 *
 * ```typescript
 * const support = yield* CamelRun.Session("support", {
 *   key: "support",
 *   model: "anthropic/claude-sonnet-5-5",
 *   instructions: "Answer support questions.",
 *   builtins: ["files", "web_fetch"],
 * });
 * ```
 */
export const Session = Resource<Session>("CamelRun.Session");

function toInput(props: SessionProps): core.SessionInput {
  const { tools, mcpServers, ...rest } = props;
  return {
    ...rest,
    ...(tools ? { tools: tools.map((t) => ({ ...t, headers: revealHeaders(t.headers) })) } : {}),
    ...(mcpServers ? { mcpServers: mcpServers.map((s) => ({ ...s, headers: revealHeaders(s.headers) })) } : {}),
  };
}

const toAttributes = (s: core.SessionState): SessionAttributes => ({ ...s, agentToken: redact(s.agentToken) });
const toState = (a: SessionAttributes): core.SessionState => ({ ...a, agentToken: reveal(a.agentToken) });

export const SessionProvider = () =>
  Provider.succeed(Session, {
    stables: ["id", "key"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return undefined;
      if (core.sessionChange(olds && toInput(olds), toInput(news)) === "replace") {
        return { action: "replace" } as const;
      }
      return undefined;
    }),
    read: Effect.fn(function* ({ olds, output }) {
      if (!output && !olds) return undefined;
      const key = output?.key ?? olds.key;
      const found = yield* call(`Reading session ${key}`, (c) => core.readSession(c, key, output && toState(output)));
      if (!found) return undefined;
      const attrs = toAttributes(found.state);
      return found.owned ? attrs : Unowned(attrs);
    }),
    reconcile: Effect.fn(function* ({ news, output }) {
      const state = yield* call(`${output ? "Updating" : "Creating"} session ${news.key}`, (c) =>
        core.reconcileSession(c, toInput(news), output && toState(output)),
      );
      return toAttributes(state);
    }),
    delete: Effect.fn(function* ({ olds, output, session }) {
      yield* session.note(`Deleting session ${output.key} and waiting for camelRun to finish...`);
      yield* call(`Deleting session ${output.key}`, (c) =>
        core.deleteSession(c, toState(output), olds?.keepRepoOnDestroy ?? false),
      );
    }),
  });
