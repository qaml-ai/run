import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TENANT_ISSUER_ID_RE,
  WAG_MAX_AUD_TENANT_CHARS,
  WAG_MAX_SCOPE_CHARS,
  WAG_MAX_URL_CHARS,
  WagNotConfiguredError,
  issuerFor,
  parseWagAuth,
  tenantIssuerId,
  wagIssuerConfig,
  type WagIssuerStore,
} from "../worker/src/credentials/wag.ts";
import type { Env } from "../worker/src/types.ts";

/**
 * The credentials core's `wag` kind (credentials/wag.ts): the CMA-parity input limits, and the issuer a credential
 * names (per tenant on hosted, one per deployment on self-host).
 */

class ParseError extends Error {
  param?: string;
  constructor(message: string, param?: string) {
    super(message);
    this.param = param;
  }
}
const s = { errors: { invalid: (message: string, param?: string) => new ParseError(message, param) } };
const refuses = (fn: () => unknown, param: string) => assert.throws(fn, (err: unknown) => err instanceof ParseError && err.param === param);

function memoryStore(): WagIssuerStore & { docs: Map<string, Record<string, unknown>>; puts: number } {
  const docs = new Map<string, Record<string, unknown>>();
  return {
    docs,
    puts: 0,
    async compatGet(ns, id) {
      return docs.get(`${ns}/${id}`) ?? null;
    },
    async compatPut(ns, id, doc, _parent, opts) {
      this.puts++;
      const k = `${ns}/${id}`;
      if (opts?.ifAbsent && docs.has(k)) return { written: false };
      docs.set(k, doc);
      return { written: true };
    },
  };
}

const env = (vars: Partial<Env>) => vars as Env;
/** Production-like: https only, no loopback. */
const P = { env: { CAMELFS_BACKEND: "cloudflare" }, prefix: "auth" };

describe("wag credentials: inputs (Managed Agents API parity)", () => {
  it("accepts the documented shape and keeps scope and aud_tenant as given", () => {
    const out = parseWagAuth(s, { type: "wag", mcp_server_url: "https://mcp.example.com/mcp", scope: "tickets:read tickets:write", aud_tenant: "acme-prod" }, P);
    assert.deepEqual(out, { url: "https://mcp.example.com/mcp", scope: "tickets:read tickets:write", audTenant: "acme-prod" });
    assert.deepEqual(parseWagAuth(s, { mcp_server_url: "https://mcp.example.com/mcp", scope: null }, P), { url: "https://mcp.example.com/mcp", scope: null, audTenant: null });
  });

  it("refuses a missing, too long or userinfo-bearing mcp_server_url", () => {
    refuses(() => parseWagAuth(s, {}, P), "auth.mcp_server_url");
    const long = `https://mcp.example.com/${"a".repeat(WAG_MAX_URL_CHARS)}`;
    refuses(() => parseWagAuth(s, { mcp_server_url: long }, P), "auth.mcp_server_url");
    assert.doesNotThrow(() => parseWagAuth(s, { mcp_server_url: `https://mcp.example.com/${"a".repeat(WAG_MAX_URL_CHARS - 24)}` }, P));
    refuses(() => parseWagAuth(s, { mcp_server_url: "https://user:pw@mcp.example.com/mcp" }, P), "auth.mcp_server_url");
    // Empty userinfo, a fragment (RFC 8707 resource), a trailing dot, http, a private host: refused by the core itself.
    for (const bad of ["https://@mcp.example.com/mcp", "https://:@mcp.example.com/mcp", "https://mcp.example.com/mcp#frag", "https://mcp.example.com./mcp", "http://mcp.example.com/mcp", "https://10.0.0.1/mcp", "https://metadata.google.internal/x", "nope"]) {
      refuses(() => parseWagAuth(s, { mcp_server_url: bad }, P), "auth.mcp_server_url");
    }
    // Another prefix names its own fields (a native surface).
    refuses(() => parseWagAuth(s, { mcp_server_url: "https://mcp.example.com/mcp", scope: "" }, { ...P, prefix: "wag" }), "wag.scope");
    assert.equal(parseWagAuth(s, { mcp_server_url: "  https://mcp.example.com:8443/mcp " }, P).url, "https://mcp.example.com:8443/mcp", "a non-default port is allowed; the URL is trimmed");
  });

  it("limits scope to 512 characters and 16 values of RFC 6749 scope-token syntax", () => {
    const url = "https://mcp.example.com/mcp";
    assert.equal(parseWagAuth(s, { mcp_server_url: url, scope: Array.from({ length: 16 }, (_, i) => `s${i}`).join(" ") }, P).scope?.split(" ").length, 16);
    refuses(() => parseWagAuth(s, { mcp_server_url: url, scope: Array.from({ length: 17 }, (_, i) => `s${i}`).join(" ") }, P), "auth.scope");
    refuses(() => parseWagAuth(s, { mcp_server_url: url, scope: "a".repeat(WAG_MAX_SCOPE_CHARS + 1) }, P), "auth.scope");
    assert.doesNotThrow(() => parseWagAuth(s, { mcp_server_url: url, scope: "a".repeat(WAG_MAX_SCOPE_CHARS) }, P));
    for (const bad of ["", "a  b", " a", "a\"b", "a\\b", "a\nb", 5]) refuses(() => parseWagAuth(s, { mcp_server_url: url, scope: bad }, P), "auth.scope");
  });

  it("limits aud_tenant to 256 printable ASCII characters without spaces", () => {
    const url = "https://mcp.example.com/mcp";
    assert.doesNotThrow(() => parseWagAuth(s, { mcp_server_url: url, aud_tenant: "~".repeat(WAG_MAX_AUD_TENANT_CHARS) }, P));
    for (const bad of ["", "a b", "x".repeat(WAG_MAX_AUD_TENANT_CHARS + 1), "é", "a\tb", 1]) refuses(() => parseWagAuth(s, { mcp_server_url: url, aud_tenant: bad }, P), "auth.aud_tenant");
  });
});

describe("wag credentials: issuers", () => {
  it("is not available without WAG_ISSUER_BASE_URL, and refuses a base that is not an https URL", () => {
    assert.throws(() => wagIssuerConfig(env({})), WagNotConfiguredError);
    for (const bad of ["http://run.example.com/v2", "https://run.example.com/v2?x=1", "https://run.example.com/v2#f", "https://localhost/v2", "nope"]) {
      assert.throws(() => wagIssuerConfig(env({ WAG_ISSUER_BASE_URL: bad, CAMELFS_BACKEND: "cloudflare" })), WagNotConfiguredError, bad);
    }
    const secretish = "shared-SECRET-VALUE-123";
    assert.throws(() => wagIssuerConfig(env({ WAG_ISSUER_BASE_URL: "https://run.example.com/v2", WAG_ISSUER_MODE: secretish })),
      (err: unknown) => err instanceof WagNotConfiguredError && err.reason === "invalid" && !err.message.includes(secretish), "a setting's value is never echoed");
    assert.throws(() => wagIssuerConfig(env({})), (err: unknown) => err instanceof WagNotConfiguredError && err.reason === "unset");
    assert.deepEqual(wagIssuerConfig(env({ WAG_ISSUER_BASE_URL: "https://run.example.com/v2/" })), { base: "https://run.example.com/v2", mode: "tenant" });
  });

  it("names one stable, opaque issuer per tenant, minted once even when two first creates race", async () => {
    const store = memoryStore();
    const e = env({ WAG_ISSUER_BASE_URL: "https://run.example.com/v2", CAMELFS_BACKEND: "cloudflare" });
    const [a, b] = await Promise.all([issuerFor(e, store), issuerFor(e, store)]);
    assert.equal(a, b);
    const id = a.slice("https://run.example.com/v2/issuers/".length);
    assert.ok(a.startsWith("https://run.example.com/v2/issuers/"));
    assert.match(id, TENANT_ISSUER_ID_RE);
    assert.equal(await issuerFor(e, store), a);
    assert.equal(await tenantIssuerId(store), id);
    // Another tenant (another object) gets another issuer.
    assert.notEqual(await issuerFor(e, memoryStore()), a);
  });

  it("names the deployment's single issuer on self-host, without touching the tenant's object", async () => {
    const store = memoryStore();
    const e = env({ WAG_ISSUER_BASE_URL: "https://agents.example.org/v2", WAG_ISSUER_MODE: "deployment", CAMELFS_BACKEND: "cloudflare" });
    assert.equal(await issuerFor(e, store), "https://agents.example.org/v2/issuers/deployment");
    assert.equal(store.puts, 0);
  });
});
