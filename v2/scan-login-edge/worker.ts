import {
  SCAN_LOGIN_HASH_HEADER,
  SCAN_LOGIN_IP_HEADER,
  SCAN_LOGIN_PATH,
  SCAN_LOGIN_PROOF_HEADER,
  SCAN_LOGIN_TOKEN,
  scanLoginNotFound,
  scanLoginProof,
  scanLoginTokenHash,
  scanLoginUnavailable,
} from "../shared/scan-login.ts";
import { primaryHostname, type PublicHostsEnv } from "../shared/public-hosts.ts";

export interface ScanLoginEdgeEnv extends PublicHostsEnv {
  SCAN_LOGIN_SECRET?: string;
  V2: { fetch(request: Request): Promise<Response> };
}

export async function handleScanLoginEdge(request: Request, env: ScanLoginEdgeEnv): Promise<Response> {
  const url = new URL(request.url);
  const secret = env.SCAN_LOGIN_SECRET?.trim();
  const host = primaryHostname(env);
  if (!secret || !host || url.origin !== `https://${host}` || url.pathname !== SCAN_LOGIN_PATH || request.method !== "GET") {
    return scanLoginNotFound();
  }

  try {
    const token = url.searchParams.size === 1 ? url.searchParams.get("t") : null;
    const hash = token && SCAN_LOGIN_TOKEN.test(token) ? await scanLoginTokenHash(secret, token) : "";
    // A same-zone Worker subrequest may derive CF-Connecting-IP from a caller-controlled x-real-ip.
    const ip = request.headers.has("cf-worker") ? "" : (request.headers.get("cf-connecting-ip") ?? "");
    const proof = await scanLoginProof(secret, ip, hash);

    // The dedicated Worker is the sole recipient of the URL and client headers.
    // A fresh request omits the query, Referer, cookies and any client-supplied proof.
    return await env.V2.fetch(new Request(new URL(SCAN_LOGIN_PATH, url.origin), {
      redirect: "manual",
      headers: {
        [SCAN_LOGIN_IP_HEADER]: ip,
        [SCAN_LOGIN_HASH_HEADER]: hash,
        [SCAN_LOGIN_PROOF_HEADER]: proof,
      },
    }));
  } catch {
    // Exception messages may contain request URLs. Return a fixed response and emit no log.
    return scanLoginUnavailable();
  }
}

export default { fetch: handleScanLoginEdge };
