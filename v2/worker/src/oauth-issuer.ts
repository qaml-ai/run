export const LEGACY_V1_OAUTH_ISSUER = "https://agents.camelai.dev";

/**
 * Migrated CamelRun v1 OAuth clients carry stateless signed `mcp_<b64url>.<sig>` IDs
 * registered when v1 advertised `issuer: "https://agents.camelai.dev"` with RFC 9207
 * `authorization_response_iss_parameter_supported: true`. Clients such as ChatGPT's
 * connector cache that issuer alongside the v1 client_id and reject callbacks whose
 * `iss` parameter does not match it.
 */
export function isLegacyV1ClientId(clientId: string): boolean {
  return /^mcp_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(clientId);
}

/**
 * Resolves the RFC 9207 `iss` authorization-response parameter for a given canonical
 * issuer and OAuth `client_id`. Preserves the legacy v1 issuer for migrated v1 signed
 * client_ids on production `https://run.camelai.com` while keeping the v2 issuer for
 * newly registered clients.
 */
export function resolveOAuthAuthorizeIssuer(
  canonicalIssuer: string,
  clientId: string | undefined,
): string {
  if (clientId && isLegacyV1ClientId(clientId) && canonicalIssuer === "https://run.camelai.com") {
    return LEGACY_V1_OAUTH_ISSUER;
  }
  return canonicalIssuer;
}
