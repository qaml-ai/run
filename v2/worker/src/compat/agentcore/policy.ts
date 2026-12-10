/**
 * Which camelRun credentials may use which AgentCore surface. Pure (no bindings), so it is unit-tested directly.
 *
 *  - The Memory facade (`/agentcore/*`): a tenant API key (bearer, or wrapped by a SigV4 access key) holding
 *    `agentcore:read`/`agentcore:write`. Agent tokens, OAuth tokens and the admin key are refused.
 *  - Access-key management (`/v2/agentcore/access-keys`) and the importer: a tenant API key only. Minting also goes
 *    through `POST /v2/tokens`, which enforces `tokens:write` and that the new key's scopes are a subset of the caller's.
 */
import { assertScope } from "../../lib/scopes.ts";
import type { AuthContext } from "../../types.ts";
import { AwsError } from "./errors.ts";

function message(err: unknown): string {
  return err instanceof Error ? err.message : "Forbidden";
}

export function assertFacadeCaller(auth: AuthContext, write: boolean): void {
  if (auth.kind !== "tenant") throw new AwsError(403, "AccessDeniedException", `The AgentCore facade needs a tenant API key, not ${auth.kind === "oauth" ? "an OAuth" : auth.kind === "agent" ? "an agent" : auth.kind === "repo" ? "a repository" : "an admin"} credential`);
  try {
    assertScope(auth, write ? ["agentcore:write"] : ["agentcore:read", "agentcore:write"]);
  } catch (err) {
    throw new AwsError(403, "AccessDeniedException", message(err));
  }
}

/** Returns an error message, or null when allowed. Used by the camelRun-style routes. */
export function keyManagerRefusal(auth: AuthContext, required: readonly string[]): string | null {
  if (auth.kind !== "tenant") return "A tenant API key is required";
  try {
    assertScope(auth, required);
  } catch (err) {
    return message(err);
  }
  return null;
}
