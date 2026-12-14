/**
 * The RPC contract between camelrun-v2-ingress and camelrun-v2-ops-mcp (`OPS_MCP` service binding).
 *
 * The ingress keeps the public routes and every check that needs a secret: operator auth for `/ops/mcp` (admin key,
 * Cloudflare Access, console cookie, ops OAuth) and the bearer check for `/ops/scan-login/mcp`. It then hands the
 * request to this Worker with what the MCP handlers need. This Worker has no route and no secrets of its own: it is
 * reachable only through a service binding, and the API Worker verifies the credentials it forwards.
 *
 * Ingress imports this file with `import type` only, so none of the MCP SDK, zod or ajv is bundled into it.
 */

export interface OpsMcpContext {
  /** The authorized operator, forwarded to the API Worker as `X-Ops-Viewer`. */
  viewer: string;
  /** Whether mutation tools may run (admin key, OAuth, or a same-origin browser request with the console header). */
  canMutate: boolean;
  /**
   * Whether the operator identity was verified by a sign-in (OAuth, Cloudflare Access or a console session) rather than
   * named by an `X-Admin-Key` caller. Credit and credential tools need it, so their audit rows name a real operator.
   */
  verifiedOperator: boolean;
  /** The ingress's `ADMIN_SECRET`, forwarded to the API Worker as `X-Admin-Key`. */
  adminKey: string;
}

export interface ScanLoginMcpContext {
  /** The verified scan-login admin bearer, forwarded to the API Worker's `/__scan/admin`. */
  adminToken: string;
}

export interface OpsMcpService {
  opsMcp(request: Request, context: OpsMcpContext): Promise<Response>;
  scanLoginMcp(request: Request, context: ScanLoginMcpContext): Promise<Response>;
}
