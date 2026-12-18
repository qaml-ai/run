// An account API key (`POST /v2/tokens`). Like `camelrun_token`: the secret is returned once, at creation, and kept
// in state; the API has no update, so a new name or scopes mints a new key and revokes the old one.

import type { ApiToken } from "@camelai/run";
import { type Change, type Client, deleteIgnoringNotFound, sameList } from "./api.ts";

export interface TokenInput {
  /** Not `console-session` or `scan-login-session`. Changing it replaces the key. */
  name: string;
  /** Such as `agent:*`, `agent:run`, `repo:read`, `billing:read`. Left out, full access. Changing it replaces the key. */
  scopes?: string[];
}

export interface TokenState {
  id: string;
  name: string;
  scopes: string[];
  prefix: string | undefined;
  createdAt: number | undefined;
  /** `cr_live_...`, only from the create. Undefined for a key adopted from the account. */
  token: string | undefined;
}

export function tokenChange(olds: TokenInput | undefined, news: TokenInput): Change {
  if (olds === undefined) return "update";
  if (olds.name !== news.name) return "replace";
  // Like RequiresReplaceIfConfigured: leaving scopes out keeps the key's.
  if (news.scopes !== undefined && !sameList(olds.scopes, news.scopes)) return "replace";
  return "update";
}

async function findToken(client: Client, id: string): Promise<ApiToken | undefined> {
  return (await client.tokens.list()).find((t) => t.id === id);
}

function toState(t: ApiToken, input: TokenInput | undefined, secret: string | undefined): TokenState {
  return {
    id: t.id,
    name: t.name ?? input?.name ?? "",
    scopes: t.scopes ?? input?.scopes ?? [],
    prefix: t.prefix,
    createdAt: t.createdAt,
    token: secret,
  };
}

/** Nothing to sync in place: a key that exists is returned as is, a missing one is minted. */
export async function reconcileToken(client: Client, input: TokenInput, output: TokenState | undefined): Promise<TokenState> {
  if (output) {
    const live = await findToken(client, output.id);
    if (live) return toState(live, input, output.token);
  }
  const created = await client.tokens.create({ name: input.name, ...(input.scopes ? { scopes: input.scopes } : {}) });
  return toState(created, input, created.token ?? created.apiKey);
}

/** Keys are found by id only: without state there is nothing to look up (and no secret to recover). */
export async function readToken(client: Client, output: TokenState | undefined): Promise<TokenState | undefined> {
  if (!output) return undefined;
  const live = await findToken(client, output.id);
  return live ? toState(live, undefined, output.token) : undefined;
}

export async function deleteToken(client: Client, state: TokenState): Promise<void> {
  await deleteIgnoringNotFound(() => client.tokens.delete(state.id));
}
