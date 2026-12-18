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

/** Undefined means invalid. An empty string is valid but omitted from the prompt.
 * Reject invisible controls before folding whitespace, so a formatter cannot change an amount. */
export function normalizeApprovalSummary(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(value)) return undefined;
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= 500 ? line : undefined;
}

/** Snapshot the requesting actor (a v3 person ID or alias), never a later participant or approver. */
export function approvalPerson(actor: string | null, senderName?: unknown) {
  const id = actor?.trim();
  if (!id || normalizeApprovalSummary(id) !== id) return;
  // API actors may themselves be full names. Match the console's personFullName convention,
  // without treating an email, session key or opaque identifier as a name.
  const fullName = /^\p{Lu}[\p{L}\p{M}'’-]*(?: \p{Lu}[\p{L}\p{M}'’-]*){1,2}$/u.test(id);
  const name = normalizeApprovalSummary(senderName ?? (fullName ? id : undefined));
  return name ? { id, name } : { id };
}

/** Only interpolate explicitly named, own scalar arguments. Never show a partial amount or identifier. */
export function approvalPrompt(tool: string, args: unknown, template?: string) {
  const prompt = { tool, args, message: `Approve execution of tool '${tool}'?` };
  const format = normalizeApprovalSummary(template);
  if (!format) return prompt;
  let valid = true;
  const expanded = format.replace(/{{([\w-]+)}}/g, (_, key: string) => {
    const value = args && typeof args === "object" && Object.hasOwn(args, key)
      ? (args as Record<string, unknown>)[key] : undefined;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const text = normalizeApprovalSummary(value);
    if (text) return text;
    valid = false;
    return "";
  });
  const summary = valid && normalizeApprovalSummary(expanded);
  return summary ? { ...prompt, summary } : prompt;
}
