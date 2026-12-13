import { openSecret, openSecretBound, sealSecret, sealSecretBound, sha256Hex, toBase64Url, vaultKeys } from "./crypto.ts";
import { apiError, fetchChecked, FetchError, singleFlight } from "./lib/reliable.ts";
import type { Env } from "./types.ts";

const issuer = "https://www.context.dev/oauth2";
const pendingKey = "context_pending";
const tokenKey = "context_oauth";
const revokePrefix = "context_revoke:";
const reconnectKey = "context_reconnect";
const purpose = "context-oauth-state";
type Pending = { hash: string; browser: string; verifier: string; expiresAt: number };
type Grant = { sealed: string; expiresAt: number; version: string };
type Tokens = { access: string; refresh: string };

function client(env: Env) {
  const client_id = env.CONTEXT_OAUTH_CLIENT_ID?.trim();
  const client_secret = env.CONTEXT_OAUTH_CLIENT_SECRET?.trim();
  const base = env.VOICE_PUBLIC_URL?.trim();
  if (!client_id || !client_secret || !base?.startsWith("https://")) return null;
  const redirect_uri = new URL("/v2/providers/context/oauth/callback", base).href;
  return { client_id, client_secret, redirect_uri };
}

function configured(env: Env) {
  const app = client(env);
  if (!app) throw apiError("context_oauth_not_configured", "Context.dev OAuth is not configured. Set CONTEXT_OAUTH_CLIENT_ID, CONTEXT_OAUTH_CLIENT_SECRET and HTTPS VOICE_PUBLIC_URL.");
  return app;
}

export async function contextTenant(env: Env, state: string) {
  try {
    return await openSecretBound(state, vaultKeys(env), purpose);
  } catch {
    throw apiError("invalid_request", "Invalid Context.dev OAuth state");
  }
}

/** One per TenantDO. Keep rotating tokens out of generic provider and model credential lookups. */
export class ContextConnection {
  private readonly refreshing = singleFlight<string, Grant>();
  private readonly revoking = singleFlight<string, boolean>();

  private readonly env: Env;
  private readonly kv: DurableObjectStorage["kv"];
  private readonly request: typeof fetch;

  constructor(env: Env, kv: DurableObjectStorage["kv"], request = fetch) {
    this.env = env;
    this.kv = kv;
    this.request = request;
  }

  private outstanding() {
    return Array.from(this.kv.list<Grant>({ prefix: revokePrefix }));
  }

  status() {
    const grant = this.kv.get<Grant>(tokenKey);
    const status = grant ? "connected" : this.kv.get(reconnectKey) ? "reconnect_required"
      : this.outstanding().length ? "pending_revocation" : "disconnected";
    return { configured: !!client(this.env), connected: !!grant, status, expiresAt: grant?.expiresAt ?? null };
  }

  handoff() {
    return { authorizeUrl: new URL("/console/models#context-dev", configured(this.env).redirect_uri).href };
  }

  async start(tenantId: string, nonce: string) {
    const { client_id, redirect_uri } = configured(this.env);
    // The authenticated ciphertext includes a fresh random IV. Only this object's latest attempt can finish.
    const state = await sealSecretBound(tenantId, vaultKeys(this.env), purpose);
    const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const params = new URLSearchParams({
      client_id, redirect_uri, state, response_type: "code", scope: "data:execute",
      code_challenge_method: "S256", code_challenge: toBase64Url(new Uint8Array(challenge)),
    });
    const expiresAt = Date.now() + 600_000;
    const browser = await sha256Hex(nonce);
    const hash = await sha256Hex(state);
    if (this.outstanding().length) throw apiError("invalid_request", "Retry Context.dev disconnect before reconnecting.");
    this.kv.put(pendingKey, { hash, browser, verifier, expiresAt });
    return { authorizeUrl: issuer + "/authorize?" + params, expiresAt };
  }

  async finish(state: string, code: string, nonce: string) {
    const { redirect_uri } = configured(this.env);
    const hash = await sha256Hex(state);
    const browser = await sha256Hex(nonce);
    const attempt = this.kv.get<Pending>(pendingKey);
    if (!nonce || !attempt || browser !== attempt.browser || !("verifier" in attempt) || hash !== attempt.hash) throw apiError("invalid_request", "Invalid Context.dev OAuth state");
    this.kv.delete(pendingKey);
    if (!attempt.verifier || attempt.expiresAt <= Date.now() || !code) {
      throw apiError("invalid_request", "Context.dev authorization expired or was denied. Start again.");
    }
    this.kv.put(pendingKey, { hash });
    try {
      const grant = await this.exchange({ grant_type: "authorization_code", code, redirect_uri, code_verifier: attempt.verifier });
      if (this.kv.get<Pending>(pendingKey)?.hash !== hash) {
        await this.queueRevocation(grant);
        throw apiError("invalid_request", "Context.dev authorization cancelled");
      }
      // Same-scope approvals share a connection. Revoking the old grant would revoke the new one too.
      // https://docs.context.dev/oauth-apps/reference
      this.kv.delete(reconnectKey);
      this.kv.put(tokenKey, grant);
    } finally {
      if (this.kv.get<Pending>(pendingKey)?.hash === hash) this.kv.delete(pendingKey);
    }
  }

  private async exchange(fields: Record<string, string>, version?: string) {
    const { client_id, client_secret } = configured(this.env);
    try {
      const response = await fetchChecked(issuer + "/token", {
        fetch: this.request, label: "Context.dev token", timeoutMs: 10_000, maxBytes: 64 * 1024, errorBodyBytes: 4096,
        init: { method: "POST", redirect: "manual", body: new URLSearchParams({ client_id, client_secret, ...fields }) },
      });
      const { access_token: access, refresh_token: refresh, expires_in, scope } = response.json<Record<string, unknown>>();
      if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh ||
          typeof expires_in !== "number" || !Number.isFinite(expires_in) || expires_in <= 0 ||
          (scope !== undefined && (typeof scope !== "string" || !scope.split(" ").includes("data:execute")))) {
        throw new Error("Invalid token response");
      }
      const sealed = await sealSecret(JSON.stringify({ access, refresh }), vaultKeys(this.env));
      return { sealed, version: crypto.randomUUID(), expiresAt: Date.now() + expires_in * 1000 };
    } catch (error) {
      if (error instanceof FetchError && (error.status === 400 || error.status === 401)) {
        let reason: unknown;
        try { reason = JSON.parse(error.body ?? "").error; } catch { /* An unreadable response proves nothing. */ }
        if (reason === "invalid_client") {
          throw apiError("context_oauth_not_configured", "Context.dev rejected the OAuth client. Check the server configuration.");
        }
        if (reason === "invalid_grant" && version && this.kv.get<Grant>(tokenKey)?.version === version) {
          this.kv.delete(tokenKey);
          this.kv.put(reconnectKey, true);
        }
      }
      throw apiError("context_oauth_exchange_failed", "Context.dev token exchange failed. Try connecting again.");
    }
  }

  private async open(grant: Grant): Promise<Tokens> {
    return JSON.parse(await openSecret(grant.sealed, vaultKeys(this.env)));
  }

  async access(rejected?: string): Promise<string | null> {
    const grant = this.kv.get<Grant>(tokenKey);
    if (!grant) return null;
    const tokens = await this.open(grant);
    const current = () => this.kv.get<Grant>(tokenKey)?.version === grant.version;
    if (!current()) return this.access(rejected);
    if (grant.expiresAt > Date.now() + 60_000 && tokens.access !== rejected) return tokens.access;
    // Context rotates the refresh token. Concurrent calls and late 401s must not reuse it.
    const updated = await this.refreshing.run(grant.version, async () => {
      const next = await this.exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh }, grant.version);
      if (current()) this.kv.put(tokenKey, next);
      return next;
    });
    const { access } = await this.open(updated);
    return this.kv.get<Grant>(tokenKey)?.version === updated.version ? access : null;
  }

  private queueRevocation(grant: Grant) {
    const key = revokePrefix + grant.version;
    this.kv.put(key, grant);
    return this.revoke(key, grant);
  }

  private revoke(key: string, grant: Grant) {
    return this.revoking.run(key, async () => {
      try {
        // Disconnect can race a rotating refresh. Persist its replacement before attempting revocation.
        const latest = await this.refreshing.run(grant.version, async () => grant).catch(() => grant);
        if (latest.version !== grant.version) this.kv.put(key, latest);
        const { refresh } = await this.open(latest);
        await fetchChecked(issuer + "/revoke", {
          fetch: this.request, label: "Context.dev revoke", timeoutMs: 10_000, maxBytes: 64 * 1024, errorBodyBytes: 0,
          init: { method: "POST", redirect: "manual", body: new URLSearchParams({ token: refresh }) },
        });
        this.kv.delete(key);
        return true;
      } catch {
        return false;
      }
    });
  }

  async disconnect() {
    const grant = this.kv.get<Grant>(tokenKey);
    this.kv.delete(pendingKey);
    this.kv.delete(tokenKey);
    this.kv.delete(reconnectKey);
    const attempts = this.outstanding().map(([key, pending]) => this.revoke(key, pending));
    if (grant) attempts.push(this.queueRevocation(grant));
    const results = await Promise.all(attempts);
    return { deleted: true, revoked: results.length > 0 && results.every(Boolean) };
  }
}
