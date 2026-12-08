/**
 * Per-deploy settings with no camelAI defaults: PUBLIC_HOSTNAMES, the /ops staff domains, and VAULT_SECRET.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../ingress/index.ts";
import { authorizeOperatorIdentity } from "../ingress/ops.ts";
import { checkWorkerConfig } from "../scripts/check-worker-config.ts";
import { normalizeHostedOrigin, primaryHostname, publicHostnames } from "../shared/public-hosts.ts";
import { openSecret, sealSecret, vaultMacHex, vaultKeys } from "../worker/src/crypto.ts";
import { ApiError } from "../worker/src/types.ts";

describe("PUBLIC_HOSTNAMES", () => {
  it("parses a comma-separated list, primary first, with no default", () => {
    assert.deepEqual(publicHostnames({ PUBLIC_HOSTNAMES: " Run.Example.com, alt.example.com ,," }), ["run.example.com", "alt.example.com"]);
    assert.equal(primaryHostname({ PUBLIC_HOSTNAMES: "run.example.com,alt.example.com" }), "run.example.com");
    assert.deepEqual(publicHostnames({}), []);
    assert.equal(primaryHostname({}), undefined);
  });

  it("the ingress refuses every request when it is unset", async () => {
    const env = { V2: { fetch: async () => new Response("v2") } };
    const res = await worker.fetch(new Request("https://run.camelai.com/v2/health"), env);
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "public_hostnames_not_configured");
  });

  it("the ingress serves the API on the primary hostname it is given, and camelAI's hosts are not special", async (t) => {
    const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
    const v2 = t.mock.fn(async (_r: Request) => new Response("v2"));
    const env = { PUBLIC_HOSTNAMES: "run.example.com,alias.example.com", V2: { fetch: v2 } };
    assert.equal(await (await worker.fetch(new Request("https://run.example.com/v2/health"), env)).text(), "v2");
    assert.equal(await (await worker.fetch(new Request("https://run.example.com/anthropic/v1/agents"), env)).text(), "v2");
    // Every public hostname serves the API (/v2 and the compatibility APIs) and /mcp.
    assert.equal(await (await worker.fetch(new Request("https://alias.example.com/mcp", { method: "POST", body: "{}" }), env)).text(), "v2");
    assert.equal(await (await worker.fetch(new Request("https://alias.example.com/v2/health"), env)).text(), "v2");
    assert.equal(await (await worker.fetch(new Request("https://alias.example.com/agentcore/memories"), env)).text(), "v2");
    // A hostname that is not listed goes to the zone's origin, camelAI's included.
    assert.equal((await worker.fetch(new Request("https://run.camelai.com/v2/health"), env)).status, 599);
    assert.equal(origin.mock.callCount(), 1);
  });

  it("OAuth maps the other public hostnames to the primary one, and only those", () => {
    const env = { PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev" };
    assert.equal(normalizeHostedOrigin("https://agents.camelai.dev", env), "https://run.camelai.com");
    assert.equal(normalizeHostedOrigin("https://run.camelai.com/mcp", env), "https://run.camelai.com");
    assert.equal(normalizeHostedOrigin("https://agents.camelai.dev", {}), "https://agents.camelai.dev");
    assert.equal(normalizeHostedOrigin("https://alias.example.com", { PUBLIC_HOSTNAMES: "run.example.com,alias.example.com" }), "https://run.example.com");
  });
});

describe("/ops staff domains (OPS_ALLOWED_EMAIL_DOMAINS)", () => {
  const camelai = { tenantId: "tnt_x", email: "someone@camelai.com", provider: "google" };
  it("admits nobody by domain when unset", () => {
    for (const env of [{}, { OPS_ALLOWED_EMAIL_DOMAINS: "" }]) {
      const r = authorizeOperatorIdentity(camelai, env as never, "console_session");
      assert.equal(r.ok, false);
      const gh = authorizeOperatorIdentity({ tenantId: "tnt_x", provider: "github", email: "x@other.com", verifiedEmails: ["a@qaml.ai"] }, env as never, "console_session");
      assert.equal(gh.ok, false);
    }
  });
  it("admits verified emails at the configured domains (camelAI production's values)", () => {
    const env = { OPS_ALLOWED_EMAIL_DOMAINS: "camelai.com,qaml.ai" } as never;
    assert.equal(authorizeOperatorIdentity(camelai, env, "console_session").ok, true);
    assert.equal(authorizeOperatorIdentity({ tenantId: "tnt_x", provider: "github", email: "x@other.com", verifiedEmails: ["a@qaml.ai"] }, env, "console_session").ok, true);
    // An unverified (password) identity is never admitted by domain.
    assert.equal(authorizeOperatorIdentity({ ...camelai, provider: "password" }, env, "console_session").ok, false);
    assert.equal(authorizeOperatorIdentity({ ...camelai, email: "x@example.com" }, env, "console_session").ok, false);
  });
});

describe("VAULT_SECRET", () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return err instanceof ApiError ? err.code : String(err);
    }
    return "no error";
  };

  it("is used exactly as set, everywhere", () => {
    assert.equal(vaultKeys({ VAULT_SECRET: "s3cret ", CAMELFS_BACKEND: "cloudflare" }).current, "s3cret ");
    assert.equal(vaultKeys({ VAULT_SECRET: "s3cret", ALLOW_DEV_VAULT_SECRET: "1" }).current, "s3cret");
  });

  it("is required on a production runtime, with or without the development flag", () => {
    assert.equal(code(() => vaultKeys({ CAMELFS_BACKEND: "cloudflare" })), "vault_secret_missing");
    assert.equal(code(() => vaultKeys({ STRIPE_MODE: "live", ALLOW_DEV_VAULT_SECRET: "1" })), "vault_secret_missing");
    assert.equal(code(() => vaultKeys({ CAMELFS_BACKEND: "cloudflare", ALLOW_DEV_VAULT_SECRET: "1", VAULT_SECRET: "" })), "vault_secret_missing");
  });

  it("has a development value only behind ALLOW_DEV_VAULT_SECRET=1 off production", () => {
    assert.equal(code(() => vaultKeys({})), "vault_secret_missing");
    assert.equal(typeof vaultKeys({ ALLOW_DEV_VAULT_SECRET: "1" }).current, "string");
  });

  it("sealing and unsealing refuse an empty secret", async () => {
    await assert.rejects(sealSecret("x", ""), (e: unknown) => e instanceof ApiError && e.code === "vault_secret_missing");
    await assert.rejects(openSecret("v1.a.b", ""), (e: unknown) => e instanceof ApiError && e.code === "vault_secret_missing");
    await assert.rejects(vaultMacHex("", "p", "m"), (e: unknown) => e instanceof ApiError && e.code === "vault_secret_missing");
  });

  it("derives the same key as before, so values sealed with the real secret still open", async () => {
    const secret = "production-like-vault-secret";
    const sealed = await sealSecret("hello", secret);
    // The key derivation is unchanged: SHA-256("camelrun-vault-v2:" + VAULT_SECRET) as an AES-GCM key.
    const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`camelrun-vault-v2:${secret}`));
    const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"]);
    const [, iv, ct] = sealed.split(".");
    const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(iv!) }, key, b64(ct!));
    assert.equal(new TextDecoder().decode(plain), "hello");
    assert.equal(await openSecret(sealed, secret), "hello");
  });

  it("check:config refuses it as a var, and the development flag, on a production runtime", () => {
    const prod = { vars: { CAMELFS_BACKEND: "cloudflare", VAULT_SECRET: "x", ALLOW_DEV_VAULT_SECRET: "1" } };
    const errors = checkWorkerConfig("prod", prod).errors.join("\n");
    assert.match(errors, /VAULT_SECRET is in vars/);
    assert.match(errors, /ALLOW_DEV_VAULT_SECRET is set on a production runtime/);
    assert.ok(checkWorkerConfig("ok", { vars: { CAMELFS_BACKEND: "cloudflare" } }).notes.some((n) => /needs secret VAULT_SECRET/.test(n)));
  });
});
