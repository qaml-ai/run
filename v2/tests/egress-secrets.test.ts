import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveEgressCredentials, type CredentialRecord } from "../worker/src/compat/vaults.ts";
import { sealSecretBound } from "../worker/src/crypto.ts";
import {
  EGRESS_BODY_BUFFER_MAX,
  EGRESS_PLACEHOLDER_PREFIX,
  egressSecretsShellEnv,
  isEgressPlaceholder,
  newEgressPlaceholder,
  normalizeEgressSecrets,
  replaceBodyBytes,
  replaceBodyChunks,
  secretNameProblem,
  substituteEgressSecrets,
  vmEgressKey,
  type EgressCredentialState,
  type EgressSecretBinding,
} from "../worker/src/lib/egress-secrets.ts";
import { sandboxNetworkKey } from "../worker/src/lib/network-policy.ts";

/**
 * The egress gateway's substitution of `environment_variable` vault credentials (`lib/egress-secrets.ts`): a
 * placeholder becomes the secret only on HTTPS requests to the credential's allowed hosts, only in the parts of the
 * request it allows; anything it must substitute and cannot fails the request; the secret is read on each request.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const SECRET = "ntn-REAL-secret-value-9f3a";

function binding(name: string, credentialId = `vcrd_${name.toLowerCase()}`): EgressSecretBinding {
  return { name, placeholder: newEgressPlaceholder(), facade: "cma", credentialId };
}

function ok(secret: string | (() => string), opts: { hosts?: string[] | "unrestricted"; header?: boolean; body?: boolean } = {}): EgressCredentialState {
  return {
    ok: true,
    networking: opts.hosts === "unrestricted" ? { type: "unrestricted" } : { type: "limited", allowed_hosts: opts.hosts ?? ["api.example.com"] },
    injection: { header: opts.header ?? true, body: opts.body ?? false },
    open: async () => (typeof secret === "function" ? secret() : secret),
  };
}

/** A resolver over fixed states, counting its calls. */
function resolver(states: Record<string, EgressCredentialState>) {
  const calls: string[][] = [];
  const fn = async (bs: EgressSecretBinding[]) => {
    calls.push(bs.map((b) => b.name));
    const out = new Map<string, EgressCredentialState>();
    for (const b of bs) if (states[b.name]) out.set(b.placeholder, states[b.name]!);
    return out;
  };
  return Object.assign(fn, { calls });
}

async function bodyOf(r: Request | Response): Promise<string> {
  return dec.decode(new Uint8Array(await r.arrayBuffer()));
}

describe("egress secrets: placeholders and bindings", () => {
  it("makes high-entropy, unique, recognisable placeholders", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const p = newEgressPlaceholder();
      assert.ok(p.startsWith(EGRESS_PLACEHOLDER_PREFIX));
      assert.ok(isEgressPlaceholder(p), p);
      assert.equal(p.length, EGRESS_PLACEHOLDER_PREFIX.length + 43);
      seen.add(p);
    }
    assert.equal(seen.size, 200);
    assert.equal(isEgressPlaceholder(`${EGRESS_PLACEHOLDER_PREFIX}short`), false);
  });

  it("validates secret names and refuses the sandbox's own variables", () => {
    for (const good of ["NOTION_API_KEY", "_x", "a1"]) assert.equal(secretNameProblem(good), null, good);
    for (const bad of ["", "1ABC", "A-B", "A B", "PATH", "HOME", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "CAMELFS_DAEMON_TOKEN", "CODEX_X", "LD_PRELOAD", 7]) {
      assert.notEqual(secretNameProblem(bad), null, String(bad));
    }
  });

  it("normalizes bindings, refuses duplicates, and folds them into the VM's egress key", () => {
    const a = binding("B_KEY"), b = binding("A_KEY");
    const norm = normalizeEgressSecrets([a, b])!;
    assert.deepEqual(norm.map((x) => x.name), ["A_KEY", "B_KEY"]);
    assert.equal(normalizeEgressSecrets([]), null);
    assert.equal(normalizeEgressSecrets(null), null);
    assert.throws(() => normalizeEgressSecrets([a, { ...b, name: "B_KEY" }]), /twice/);
    assert.throws(() => normalizeEgressSecrets([a, { ...b, placeholder: a.placeholder }]), /repeats/);
    assert.throws(() => normalizeEgressSecrets([{ ...a, placeholder: "real-secret" }]), /malformed/);
    assert.throws(() => normalizeEgressSecrets([{ ...a, facade: "x" }]), /facade/);
    assert.throws(() => normalizeEgressSecrets([{ ...a, name: "PATH" }]), /reserved/);
    // No bindings: the key is the network policy's alone (VMs from before are reused as they were).
    assert.equal(vmEgressKey(null, null), "");
    assert.equal(vmEgressKey({ allowedHosts: ["x.com"] }, []), sandboxNetworkKey({ allowedHosts: ["x.com"] }));
    const key = vmEgressKey(null, norm);
    assert.ok(key.startsWith("|secrets:A_KEY="));
    assert.notEqual(vmEgressKey(null, [binding("A_KEY")]), key, "another placeholder is another VM");
    assert.ok(vmEgressKey({ allowedHosts: ["x.com"] }, norm).startsWith("limited:x.com|secrets:"));
    assert.deepEqual(egressSecretsShellEnv(norm), { A_KEY: b.placeholder, B_KEY: a.placeholder });
    assert.ok(!JSON.stringify(norm).includes(SECRET));
  });
});

describe("egress secrets: the gateway's substitution", () => {
  it("substitutes in headers for an allowed host only, and leaves the placeholder elsewhere", async () => {
    const b = binding("NOTION_API_KEY");
    const r = resolver({ NOTION_API_KEY: ok(SECRET) });
    const hit = await substituteEgressSecrets(
      new Request("https://api.example.com/v1/users", { headers: { Authorization: `Bearer ${b.placeholder}`, "X-Other": "keep" } }),
      [b], r,
    ) as Request;
    assert.ok(hit instanceof Request);
    assert.equal(hit.headers.get("authorization"), `Bearer ${SECRET}`);
    assert.equal(hit.headers.get("x-other"), "keep");
    assert.equal(hit.redirect, "manual", "a redirect never carries the secret to another host");

    for (const url of ["https://evil.example.org/", "https://api.example.com.evil.org/", "https://sub.api.example.com/"]) {
      const miss = await substituteEgressSecrets(new Request(url, { headers: { Authorization: `Bearer ${b.placeholder}` } }), [b], r) as Request;
      assert.equal(miss.headers.get("authorization"), `Bearer ${b.placeholder}`, url);
    }
    // Plain HTTP is never substituted, even to an allowed host, and the vault is not read.
    const before = r.calls.length;
    const http = await substituteEgressSecrets(new Request("http://api.example.com/", { headers: { Authorization: `Bearer ${b.placeholder}` } }), [b], r) as Request;
    assert.equal(http.headers.get("authorization"), `Bearer ${b.placeholder}`);
    assert.equal(r.calls.length, before);
  });

  it("matches wildcards on subdomains only, never substitutes to an IP address, and unrestricted anywhere", async () => {
    const b = binding("K");
    const at = async (url: string, state: EgressCredentialState) =>
      ((await substituteEgressSecrets(new Request(url, { headers: { "X-Key": b.placeholder } }), [b], resolver({ K: state }))) as Request).headers.get("x-key");
    assert.equal(await at("https://a.example.com/", ok(SECRET, { hosts: ["*.example.com"] })), SECRET);
    assert.equal(await at("https://example.com/", ok(SECRET, { hosts: ["*.example.com"] })), b.placeholder);
    // IP literals are never substituted, whatever the credential or the VM's network policy says (lib/egress-secrets.ts).
    assert.equal(await at("https://192.0.2.1/", ok(SECRET, { hosts: ["192.0.2.1"] })), b.placeholder);
    assert.equal(await at("https://anything.test/", ok(SECRET, { hosts: "unrestricted" })), SECRET);
    assert.equal(await at("https://API.EXAMPLE.COM/", ok(SECRET)), SECRET, "host case does not matter");
  });

  it("does not read the vault for a request with no placeholder and no body", async () => {
    const r = resolver({ K: ok(SECRET) });
    const req = new Request("https://api.example.com/", { headers: { Authorization: "Bearer other" } });
    assert.equal(await substituteEgressSecrets(req, [binding("K")], r), req);
    assert.equal(r.calls.length, 0);
  });

  it("substitutes in the body only when the credential enables it, and only for allowed hosts", async () => {
    const b = binding("TOKEN");
    const form = () => `grant_type=client_credentials&client_secret=${b.placeholder}&x=${b.placeholder}`;
    const post = (url: string) => new Request(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form() });
    // Header-only (the narrower default of the Console and OpenAI): the body keeps the placeholder.
    const headerOnly = await substituteEgressSecrets(post("https://api.example.com/token"), [b], resolver({ TOKEN: ok(SECRET) })) as Request;
    assert.equal(await bodyOf(headerOnly), form());
    // Body enabled: replaced, with an exact Content-Length.
    const both = resolver({ TOKEN: ok(SECRET, { body: true }) });
    const sub = await substituteEgressSecrets(post("https://api.example.com/token"), [b], both) as Request;
    const text = await bodyOf(sub);
    assert.equal(text, `grant_type=client_credentials&client_secret=${SECRET}&x=${SECRET}`);
    // Body enabled, header disabled: headers keep the placeholder.
    const bodyOnly = await substituteEgressSecrets(
      new Request("https://api.example.com/", { method: "POST", headers: { Authorization: b.placeholder }, body: b.placeholder }),
      [b], resolver({ TOKEN: ok(SECRET, { header: false, body: true }) }),
    ) as Request;
    assert.equal(bodyOnly.headers.get("authorization"), b.placeholder);
    assert.equal(await bodyOf(bodyOnly), SECRET);
    // Another host: untouched.
    const other = await substituteEgressSecrets(post("https://other.example.org/token"), [b], both) as Request;
    assert.equal(await bodyOf(other), form());
  });

  it("streams bodies above the buffer limit and finds placeholders split across chunks", async () => {
    const b = binding("BIG");
    const lookup = (p: string) => (p === b.placeholder ? enc.encode(SECRET) : null);
    const doc = `head ${b.placeholder} middle ${b.placeholder}${b.placeholder} ${EGRESS_PLACEHOLDER_PREFIX}notone tail ${EGRESS_PLACEHOLDER_PREFIX.slice(0, 5)}`;
    const want = doc.replaceAll(b.placeholder, SECRET);
    assert.equal(dec.decode(replaceBodyBytes(enc.encode(doc), lookup)), want);
    const bytes = enc.encode(doc);
    for (const size of [1, 2, 7, 13, 54, 55, 56, 100]) {
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
      assert.equal(dec.decode(await replaceBodyChunks(chunks, lookup)), want, `chunks of ${size}`);
    }
    // A request without a known length goes through the stream path.
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 9) c.enqueue(bytes.slice(i, i + 9)); c.close(); } });
    const req = new Request("https://api.example.com/", { method: "PUT", body: stream, duplex: "half" } as RequestInit);
    const sub = await substituteEgressSecrets(req, [b], resolver({ BIG: ok(SECRET, { body: true }) })) as Request;
    assert.equal(await bodyOf(sub), want);
    assert.ok(EGRESS_BODY_BUFFER_MAX >= 1024 * 1024);
  });

  it("reads the secret on every request, so a rotation applies to the next one", async () => {
    const b = binding("ROTATING");
    let current = "secret-v1";
    const r = resolver({ ROTATING: ok(() => current) });
    const send = async () => ((await substituteEgressSecrets(new Request("https://api.example.com/", { headers: { "X-Api-Key": b.placeholder } }), [b], r)) as Request).headers.get("x-api-key");
    assert.equal(await send(), "secret-v1");
    current = "secret-v2";
    assert.equal(await send(), "secret-v2");
  });

  it("fails the request, never sends it, when it cannot substitute", async () => {
    const b = binding("GONE");
    const header = () => new Request("https://api.example.com/", { headers: { Authorization: `Bearer ${b.placeholder}` } });
    const gone = await substituteEgressSecrets(header(), [b], resolver({ GONE: { ok: false, reason: "the credential was archived" } }));
    assert.ok(gone instanceof Response);
    assert.equal(gone.status, 502);
    assert.equal(gone.headers.get("x-camelrun-egress"), "credential_unavailable");
    const msg = await gone.text();
    assert.match(msg, /\$GONE/);
    assert.match(msg, /archived/);
    assert.match(msg, /not sent/);
    // Missing from the vault altogether.
    assert.equal((await substituteEgressSecrets(header(), [b], resolver({})) as Response).status, 502);
    // The secret does not decrypt.
    const broken: EgressCredentialState = { ok: true, networking: { type: "limited", allowed_hosts: ["api.example.com"] }, injection: { header: true, body: false }, open: async () => { throw new Error("bad tag"); } };
    const bad = await substituteEgressSecrets(header(), [b], resolver({ GONE: broken })) as Response;
    assert.equal(bad.status, 502);
    assert.match(await bad.text(), /could not be decrypted/);
    // The vault cannot be read.
    const down = await substituteEgressSecrets(header(), [b], async () => { throw new Error("TenantDO unavailable"); }) as Response;
    assert.equal(down.status, 502);
    // A gone credential's placeholder in a scanned body fails the request too.
    const live = binding("LIVE");
    const payload = `a=${live.placeholder}&b=${b.placeholder}`;
    const states = { LIVE: ok(SECRET, { body: true }), GONE: { ok: false as const, reason: "the credential was deleted" } };
    const body = await substituteEgressSecrets(
      new Request("https://api.example.com/", { method: "POST", headers: { "Content-Length": String(payload.length) }, body: payload }),
      [live, b], resolver(states),
    ) as Response;
    assert.ok(body instanceof Response);
    assert.equal(body.status, 502);
    assert.ok(!(await body.text()).includes(SECRET));
    // No length but within the buffer limit: read whole first, so it fails before anything is sent too.
    const unsized = await substituteEgressSecrets(new Request("https://api.example.com/", { method: "POST", body: payload }), [live, b], resolver(states)) as Response;
    assert.ok(unsized instanceof Response);
    assert.equal(unsized.status, 502);
    // Streamed (above the buffer limit): the body errors at that placeholder, so the request cannot complete.
    const big = enc.encode(`${"x".repeat(EGRESS_BODY_BUFFER_MAX)}${payload}`);
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < big.length; i += 1 << 20) c.enqueue(big.slice(i, i + (1 << 20))); c.close(); } });
    const streamed = await substituteEgressSecrets(new Request("https://api.example.com/", { method: "POST", body: stream, duplex: "half" } as RequestInit), [live, b], resolver(states)) as Request;
    await assert.rejects(streamed.arrayBuffer(), /\$GONE/);
    // A request that does not carry a gone credential's placeholder is not affected.
    const fine = await substituteEgressSecrets(new Request("https://api.example.com/", { headers: { "X-Key": live.placeholder } }), [live, b], resolver({ LIVE: ok(SECRET), GONE: { ok: false, reason: "gone" } })) as Request;
    assert.equal(fine.headers.get("x-key"), SECRET);
  });
});

describe("egress secrets: the vault resolver", () => {
  const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
  const env = { VAULT_SECRET } as never;
  const record = (id: string, over: Partial<CredentialRecord> = {}): CredentialRecord => ({
    id, vault_id: "vlt_1", name: null, metadata: {}, auth_type: "environment_variable", mcp_server_url: "", url_key: `env:${over.secret_name ?? "API_KEY"}`,
    secret_name: "API_KEY", networking: { type: "limited", allowed_hosts: ["api.example.com"] }, injection_location: { header: true, body: false },
    created_at: 0, updated_at: 0, archived_at: null, sealed: null, ...over,
  });

  it("opens the secret bound to its tenant, facade and credential, and reports what is gone", async () => {
    const aad = (tenant: string, id: string) => `vault-credential:${tenant}:cma:${id}`;
    const docs: Record<string, CredentialRecord> = {
      vcrd_ok: record("vcrd_ok", { sealed: await sealSecretBound(SECRET, VAULT_SECRET, aad("ten_a", "vcrd_ok")) }),
      vcrd_archived: record("vcrd_archived", { archived_at: 1 }),
      vcrd_bearer: record("vcrd_bearer", { auth_type: "static_bearer", sealed: "b1.x.y" }),
      vcrd_other_tenant: record("vcrd_other_tenant", { sealed: await sealSecretBound(SECRET, VAULT_SECRET, aad("ten_b", "vcrd_other_tenant")) }),
    };
    const tenant = { compatGetMany: async (_ns: string, ids: string[]) => ids.map((id) => (docs[id] ? { credential: docs[id] } : null)) } as never;
    const bs = ["vcrd_ok", "vcrd_archived", "vcrd_bearer", "vcrd_missing", "vcrd_other_tenant"].map((id) => ({ ...binding("API_KEY", id) }));
    const states = await resolveEgressCredentials(env, tenant, "ten_a", bs);
    const s = (i: number) => states.get(bs[i]!.placeholder)!;
    assert.ok(s(0).ok);
    assert.equal(await (s(0) as Extract<EgressCredentialState, { ok: true }>).open(), SECRET);
    assert.deepEqual(s(1), { ok: false, reason: "the credential was archived" });
    assert.equal(s(2).ok, false);
    assert.deepEqual(s(3), { ok: false, reason: "the credential was deleted" });
    // Sealed for another tenant: it does not open here, so the gateway fails the request.
    await assert.rejects((s(4) as Extract<EgressCredentialState, { ok: true }>).open());
  });
});
