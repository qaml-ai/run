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
import { readSecret, type SecretsStoreBinding, type SecretSourcesEnv } from "../shared/secret-sources.ts";

export interface ScanLoginEdgeEnv extends PublicHostsEnv, SecretSourcesEnv {
  SCAN_LOGIN_SECRET?: string;
  /** SCAN_LOGIN_SECRET from Secrets Store, with SECRET_SOURCES=SCAN_LOGIN_SECRET=store (shared/secret-sources.ts). */
  STORE_SCAN_LOGIN_SECRET?: SecretsStoreBinding;
  V2: { fetch(request: Request): Promise<Response> };
}

export async function handleScanLoginEdge(request: Request, env: ScanLoginEdgeEnv): Promise<Response> {
  const url = new URL(request.url);
  const host = primaryHostname(env);
  if (!host || url.origin !== `https://${host}` || url.pathname !== SCAN_LOGIN_PATH || request.method !== "GET") {
    return scanLoginNotFound();
  }
  let secret: string | undefined;
  try {
    secret = (await readSecret(env, "SCAN_LOGIN_SECRET"))?.trim();
  } catch {
    // A Secrets Store read that failed (secret_binding_missing, secret_store_unavailable). This door names nothing:
    // a fixed response, as for every other failure here.
    return scanLoginUnavailable();
  }
  if (!secret) return scanLoginNotFound();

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
