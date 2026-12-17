import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { call } from "./Client.ts";
import * as core from "./core/token.ts";
import type { Providers } from "./Providers.ts";
import { redact, reveal } from "./secret.ts";

export type TokenProps = core.TokenInput;

export interface TokenAttributes extends Omit<core.TokenState, "token"> {
  /** The secret (`cr_live_...`), returned once, when the key is made. */
  token: Redacted.Redacted<string> | undefined;
}

export type Token = Resource<"CamelRun.Token", TokenProps, TokenAttributes, never, Providers>;

/**
 * An account API key (`POST /v2/tokens`). The secret is returned once and kept in state as a `Redacted`. The API has no
 * update, so a new `name` or `scopes` mints a new key and revokes the old one.
 *
 * ```typescript
 * const dashboard = yield* CamelRun.Token("dashboard", { name: "dashboard", scopes: ["agent:read", "billing:read"] });
 * ```
 */
export const Token = Resource<Token>("CamelRun.Token");

const toAttributes = (s: core.TokenState): TokenAttributes => ({ ...s, token: redact(s.token) });
const toState = (a: TokenAttributes): core.TokenState => ({ ...a, token: reveal(a.token) });

export const TokenProvider = () =>
  Provider.succeed(Token, {
    stables: ["id", "name", "scopes", "prefix", "createdAt", "token"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return undefined;
      return core.tokenChange(olds, news) === "replace" ? ({ action: "replace" } as const) : undefined;
    }),
    read: Effect.fn(function* ({ output }) {
      if (!output) return undefined;
      const live = yield* call(`Reading API key ${output.name}`, (c) => core.readToken(c, toState(output)));
      return live && toAttributes(live);
    }),
    reconcile: Effect.fn(function* ({ news, output }) {
      const state = yield* call(`Creating API key ${news.name}`, (c) =>
        core.reconcileToken(c, news, output && toState(output)),
      );
      return toAttributes(state);
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* call(`Revoking API key ${output.name}`, (c) => core.deleteToken(c, toState(output)));
    }),
  });
