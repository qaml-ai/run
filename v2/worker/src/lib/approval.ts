import * as Effect from "effect/Effect";

/**
 * `approvalRequired` matching. An entry is an exact tool name, a prefix ending in `*` (`docs__*` covers an MCP
 * server), or an exemption `!name` that takes one exact tool name out of a prefix entry (`docs__*` with
 * `!docs__search` asks for every `docs` tool but `search`, including tools the server reports later).
 *
 * Fails closed: an exact entry always asks, even when the same name is also exempted; an exemption only lifts a
 * prefix match, never an exact one.
 */
export function approvalListMatches(list: readonly string[] | undefined, toolName: string): boolean {
  if (!list?.length) return false;
  let prefixed = false;
  let exempt = false;
  for (const entry of list) {
    if (entry.startsWith("!")) {
      if (entry.slice(1) === toolName) exempt = true;
    } else if (entry.endsWith("*")) {
      if (toolName.startsWith(entry.slice(0, -1))) prefixed = true;
    } else if (entry === toolName) {
      return true;
    }
  }
  return prefixed && !exempt;
}

export const approvalListMatchesEffect = Effect.fn("Approval.listMatches")(
  (list: readonly string[] | undefined, toolName: string) => Effect.sync(() => approvalListMatches(list, toolName)),
);
