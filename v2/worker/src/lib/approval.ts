/** Additional file mutations gated by write_file/edit_file or Managed Agents write/edit. */
export const FILES_WRITE_EXTRAS = ["delete_file", "repo_restore", "repo_checkpoint"];
const PATCH_OPERATIONS = ["write", "edit", "delete_file"];

/** Make the inherited patch gate visible on imports without displacing any of the 256 approval rules. */
export function importedApprovals(entries: Iterable<string>): string[] {
  const rules = new Set(entries);
  if (rules.size < 256 && PATCH_OPERATIONS.some(name => rules.has(name))) rules.add("apply_patch");
  return [...rules];
}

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
  // A patch can create, edit, move and delete files in one call. Existing policies must still gate it,
  // including on agents created before apply_patch and in nested codemode calls.
  if (toolName === "apply_patch" && PATCH_OPERATIONS.some(name => approvalListMatches(list, name))) return true;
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
