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
import { createCredential, type VaultRecord, type VaultScope } from "../worker/src/compat/vaults.ts";
import type { CredentialRecord } from "../worker/src/credentials/store.ts";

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
    // WHATWG parsing quirks: control characters anywhere, single-slash and backslash separators, empty userinfo.
    for (const bad of ["https://mcp.example.com/mcp\r\n/x", "https://mcp.example.com/mcp\t/x", "https:/@mcp.example.com/mcp", "https:\\\\@mcp.example.com/mcp",
      "https:/\\@mcp.example.com/mcp", "ht\ttps://@mcp.example.com/mcp", "https://mcp.example.com\\@evil.example/mcp", "https://mcp.example.com/\u007f"]) {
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
    for (const bad of ["https://run.example.com./v2", "https://run.example.com", "https://run.example.com/v1", "https://run.example.com/v2/x", "http://run.example.com/v2", "https://run.example.com/v2?x=1", "https://run.example.com/v2#f", "https://localhost/v2", "nope"]) {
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

/** A tenant's facade documents in memory (`compatPut`/`compatGet`/`compatList`/`compatDelete`), with an optional stale list. */
function memoryTenant(opts: { staleList?: CredentialRecord[] } = {}) {
  const docs = new Map<string, { doc: Record<string, unknown>; parent: string | null }>();
  return {
    docs,
    async compatPut(ns: string, id: string, doc: Record<string, unknown>, parent?: string | null, o?: { ifAbsent?: boolean }) {
      const k = `${ns}/${id}`;
      if (o?.ifAbsent && docs.has(k)) return { createdAt: 0, updatedAt: 0, written: false };
      docs.set(k, { doc, parent: parent ?? null });
      return { createdAt: 0, updatedAt: 0, written: true };
    },
    async compatGet(ns: string, id: string) {
      return docs.get(`${ns}/${id}`)?.doc ?? null;
    },
    async compatDelete(ns: string, id: string) {
      return docs.delete(`${ns}/${id}`);
    },
    async compatList(ns: string, o: { parent?: string | null } = {}) {
      // A list read before another request archived a credential (the race the URL claim decides).
      if (opts.staleList && ns.endsWith(".vault_credential")) return { docs: opts.staleList.map((credential) => ({ credential })), next: null };
      const out = [...docs.entries()].filter(([k, v]) => k.startsWith(`${ns}/`) && (o.parent === undefined || v.parent === o.parent)).map(([, v]) => v.doc);
      return { docs: out, next: null };
    },
  };
}

const scopeOf = (env: Partial<Env>, tenant: ReturnType<typeof memoryTenant>): VaultScope => ({
  env: env as Env, tenantId: "tnt_mem", tenant: tenant as unknown as VaultScope["tenant"], prefix: "cma",
  errors: {
    invalid: (m, param) => Object.assign(new Error(m), { code: "invalid", param }),
    notFound: (kind, id) => Object.assign(new Error(`${kind} ${id}`), { code: "not_found" }),
    conflict: (m) => Object.assign(new Error(m), { code: "conflict" }),
    unavailable: (m) => Object.assign(new Error(m), { code: "unavailable" }),
  },
});
const vault: VaultRecord = { id: "vlt_mem", name: "v", metadata: {}, created_at: 1, updated_at: 1, archived_at: null };
const wagInput = (id: string) => ({ id, name: null, metadata: {}, url: { url: "https://mcp.example.com/mcp", key: "https://mcp.example.com/mcp" }, wag: { scope: null, aud_tenant: null } });
const WAG_ENV = { WAG_ISSUER_BASE_URL: "https://run.example.test/v2", CAMELFS_BACKEND: "cloudflare" as const };
const claims = (t: ReturnType<typeof memoryTenant>) => [...t.docs.keys()].filter((k) => k.startsWith("cma.vault_key/"));
const minted = (t: ReturnType<typeof memoryTenant>) => [...t.docs.keys()].filter((k) => k.startsWith("wag.issuer/"));

describe("wag credentials: createCredential", () => {
  it("creates one without VAULT_SECRET: nothing is sealed", async () => {
    const t = memoryTenant();
    const cred = await createCredential(scopeOf(WAG_ENV, t), vault, wagInput("vcrd_a"));
    assert.equal(cred.sealed, null);
    assert.match(String(cred.wag?.issuer), /^https:\/\/run\.example\.test\/v2\/issuers\/iss_[a-z0-9]{26}$/);
    assert.equal(claims(t).length, 1);
  });

  it("names the issuer after the URL is claimed, so a stale list never yields a credential without one", async () => {
    const stale = await createCredential(scopeOf(WAG_ENV, memoryTenant()), vault, wagInput("vcrd_old"));
    // The list still shows the old active credential for this URL, but its claim is gone (archived meanwhile).
    const t = memoryTenant({ staleList: [stale] });
    const cred = await createCredential(scopeOf(WAG_ENV, t), vault, wagInput("vcrd_new"));
    assert.match(String(cred.wag?.issuer), /\/issuers\/iss_[a-z0-9]{26}$/);
    const stored = (t.docs.get("cma.vault_credential/vcrd_new")?.doc.credential ?? null) as CredentialRecord | null;
    assert.equal(stored?.wag?.issuer, cred.wag?.issuer);
  });

  it("a malformed setting is a 503 wag_unavailable naming no value; unset is the caller's 400; neither claims the URL or mints an issuer", async () => {
    const secretish = "MODE-holds-a-SECRET-9f1";
    const t = memoryTenant();
    await assert.rejects(createCredential(scopeOf({ ...WAG_ENV, WAG_ISSUER_MODE: secretish }, t), vault, wagInput("vcrd_b")), (err: unknown) => {
      const e = err as { status?: number; code?: string; message: string };
      return e.status === 503 && e.code === "wag_unavailable" && !e.message.includes(secretish);
    });
    await assert.rejects(createCredential(scopeOf({ ...WAG_ENV, WAG_ISSUER_BASE_URL: "https://run.example.com./v2" }, t), vault, wagInput("vcrd_b")),
      (err: unknown) => (err as { code?: string }).code === "wag_unavailable");
    await assert.rejects(createCredential(scopeOf({ CAMELFS_BACKEND: "cloudflare" }, t), vault, wagInput("vcrd_c")),
      (err: unknown) => (err as { code?: string }).code === "invalid" && /WAG_ISSUER_BASE_URL/.test((err as Error).message));
    assert.deepEqual(claims(t), []);
    assert.deepEqual(minted(t), []);
  });

  it("a duplicate URL is a 409 that mints no issuer", async () => {
    const t = memoryTenant();
    await t.compatPut("cma.vault_key", "vlt_mem https://mcp.example.com/mcp", { credential_id: "vcrd_other" }, "vlt_mem");
    await assert.rejects(createCredential(scopeOf(WAG_ENV, t), vault, wagInput("vcrd_d")), (err: unknown) => (err as { code?: string }).code === "conflict");
    assert.deepEqual(minted(t), []);
  });
});
