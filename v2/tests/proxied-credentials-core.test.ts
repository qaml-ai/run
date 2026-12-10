/**
 * Proxied credentials, the shared core (credentials/, lib/egress-secrets.ts, lib/egress-mask.ts,
 * lib/public-suffix.ts): host rules, native bindings and their VM key, the git helper's environment, the gateway's
 * substitution rules (host first, query per parameter, Basic opt-in, never to IPs or other ports, the pre-scan),
 * response masking, attachments and their merge, placeholders of children and forks, and that facade records sealed
 * before the core existed still open (fixtures).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { rebindPlaceholders } from "../worker/src/credentials/bindings.ts";
import {
  assertCredentialsConfirmed,
  attachesCredential,
  childEgressSecrets,
  combineBindings,
  credentialHostReachable,
  deleteCredential,
  putCredential,
  normalizeCredentialAttachments,
  parseAllowedHosts,
  parseCredentialPut,
  renderCredential,
  resolveNativeBindings,
  type NativeCredentialRecord,
} from "../worker/src/credentials/native.ts";
import { resolveEgressCredentials } from "../worker/src/credentials/resolver.ts";
import { openCredentialValue, sealCredentialValue } from "../worker/src/credentials/store.ts";
import { bindingsFor } from "../worker/src/credentials/bindings.ts";
import { ByteMasker, EGRESS_MASK_MARKER, basicMaskForms, maskChunks, maskEgressResponse, secretMaskForms } from "../worker/src/lib/egress-mask.ts";
import { assertCanMintScopes, hasScope, scopeGrants } from "../worker/src/lib/scopes.ts";
import { assertTenantScope } from "../worker/src/auth.ts";
import { assertSandboxPolicyConfirmed } from "../worker/src/lib/sandbox-policy.ts";
import {
  egressSecretsKey,
  egressSecretsShellEnv,
  gitHelperShellEnv,
  isPreNativeBindingRejection,
  nativeEnvNameProblem,
  newEgressPlaceholder,
  normalizeEgressSecrets,
  secretNameProblem,
  substituteEgressRequest,
  unsubstitutableReason,
  type EgressCredentialState,
  type EgressSecretBinding,
} from "../worker/src/lib/egress-secrets.ts";
import { credentialHostRuleProblem } from "../worker/src/lib/public-suffix.ts";
import { validEnvName } from "../worker/src/lib/sandbox-env.ts";
import { redactAgentConfigFields } from "../worker/src/lib/redact.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const SECRET = "sk_live_REAL-value_9f3a&x=1#frag+%2F";
const CRD = "crd_AAAAAAAAAAAAAAAAAAAAAAAA";

function nb(name: string, over: Partial<EgressSecretBinding> = {}): EgressSecretBinding {
  return { name, placeholder: newEgressPlaceholder(), facade: "v2", credentialId: CRD, key: "stripe", ...over };
}

function ok(secret: string, opts: { hosts?: string[]; header?: boolean; body?: boolean; query?: boolean; basic?: boolean } = {}): EgressCredentialState {
  return {
    ok: true,
    networking: { type: "limited", allowed_hosts: opts.hosts ?? ["api.example.com"] },
    injection: { header: opts.header ?? true, body: opts.body ?? false, query: opts.query ?? false, basic: opts.basic ?? false },
    open: async () => secret,
  };
}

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

async function sent(r: Awaited<ReturnType<typeof substituteEgressRequest>>): Promise<{ url: string; headers: Headers; body: string; masks: string[] }> {
  assert.ok(!(r instanceof Response), "the request is sent");
  return { url: r.request.url, headers: r.request.headers, body: r.request.body ? dec.decode(new Uint8Array(await r.request.arrayBuffer())) : "", masks: r.masks };
}

describe("host rules: public suffixes, internal names, IPs and ports", () => {
  it("refuses wildcards over public and private suffixes, and internal names", () => {
    for (const bad of ["*.com", "*.co.uk", "*.com.au", "*.workers.dev", "*.github.io", "*.githubusercontent.com", "*.amazonaws.com", "*.s3.amazonaws.com", "*.eu-west-1.amazonaws.com", "*.vercel.app", "*.herokuapp.com", "*.ngrok-free.app", "localhost", "metadata.google.internal", "*.internal", "db.local", "x.test", "co.uk", "com"]) {
      assert.notEqual(credentialHostRuleProblem(bad), null, bad);
    }
    // Exact hosts on a platform's suffix are one destination each (as v1): httpbin.org, herokuapp.com, workers.dev.
    for (const good of ["api.stripe.com", "*.example.com", "myapp.workers.dev", "*.myapp.workers.dev", "api.github.com", "*.bbc.co.uk", "example.co.uk", "httpbin.org", "herokuapp.com", "workers.dev"]) {
      assert.equal(credentialHostRuleProblem(good), null, good);
    }
  });

  it("refuses wildcards over regional cloud levels and registry-run second-level names", () => {
    for (const bad of ["*.a.run.app", "*.r.appspot.com", "*.nyc3.digitaloceanspaces.com", "*.azurecontainerapps.io", "*.x.azurecontainerapps.io", "*.app.github.dev", "*.cloudfunctions.net", "*.s3.us-west-000.backblazeb2.com", "*.me.uk", "*.asn.au", "*.id.au", "*.pp.se", "*.eu.org", "*.uk.com", "*.us.com", "*.eu.com", "*.co.com", "*.gb.net"]) {
      assert.notEqual(credentialHostRuleProblem(bad), null, bad);
    }
    for (const good of ["myservice-abc.a.run.app", "myapp.appspot.com", "*.mycompany.me.uk", "id.me", "api.id.me", "foo.eu.org"]) {
      assert.equal(credentialHostRuleProblem(good), null, good);
    }
  });

  it("parses allowedHosts: 1 to 100 names, no IP, port, scheme or path", () => {
    assert.deepEqual(parseAllowedHosts(["API.Stripe.com", "*.example.com", "api.stripe.com"]), ["*.example.com", "api.stripe.com"]);
    for (const bad of [[], ["10.0.0.1"], ["api.example.com:8443"], ["https://api.example.com"], ["api.example.com/v1"], ["*.com"], ["[::1]"], Array.from({ length: 101 }, (_, i) => `h${i}.example.com`)]) {
      assert.throws(() => parseAllowedHosts(bad), /allowedHosts/, JSON.stringify(bad).slice(0, 60));
    }
  });

  it("validates a credential PUT: min 8 characters, known fields, inject values, native names", () => {
    assert.throws(() => parseCredentialPut({ value: "short" }), /8 to 8192/);
    assert.throws(() => parseCredentialPut({ value: "x".repeat(8193) }), /8 to 8192/);
    assert.throws(() => parseCredentialPut({ value: "abcdefgh\n" }), /line breaks/);
    assert.throws(() => parseCredentialPut({ secret: "abcdefgh" }), /not a credential field/);
    assert.throws(() => parseCredentialPut({ inject: ["cookie"] }), /inject/);
    assert.throws(() => parseCredentialPut({ envName: "GIT_CONFIG_COUNT" }), /reserved/);
    assert.deepEqual(parseCredentialPut({ value: "abcdefgh", inject: ["query", "basic"] }).inject, { header: false, query: true, body: false, basic: true });
  });

  it("reserves git and facade prefixes for native names only, and GIT_CONFIG_* in sandbox.env", () => {
    for (const bad of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_ASKPASS", "SSH_AUTH_SOCK", "CMA_X", "PATH"]) assert.notEqual(nativeEnvNameProblem(bad), null, bad);
    // A facade's existing secret_name keeps working.
    assert.equal(secretNameProblem("CMA_X"), null);
    assert.equal(validEnvName("GIT_CONFIG_COUNT"), false);
    assert.equal(validEnvName("GIT_CONFIG_VALUE_0"), false);
    assert.equal(validEnvName("MY_VAR"), true);
  });
});

describe("native bindings: validation, VM key, git helper environment", () => {
  it("accepts v2 bindings with an immutable id and key, refuses malformed ones and old-code shapes", () => {
    const b = nb("STRIPE_KEY");
    assert.deepEqual(normalizeEgressSecrets([b]), [b]);
    assert.throws(() => normalizeEgressSecrets([{ ...b, credentialId: "stripe" }]), /native credentialId/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, key: undefined }]), /native key/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, name: "GIT_CONFIG_COUNT" }]), /reserved/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, facade: "cma", key: undefined, git: { username: "x", hosts: ["a.example.com"] } }]), /native/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, git: { username: "x'; rm -rf /", hosts: ["a.example.com"] } }]), /git username/);
    assert.throws(() => normalizeEgressSecrets([{ ...b, git: { username: "x", hosts: Array.from({ length: 17 }, (_, i) => `h${i}.example.com`) } }]), /git hosts/);
  });

  it("keeps facade VM keys exactly as before and marks native ones (id and git helper included)", () => {
    const ph = newEgressPlaceholder();
    assert.equal(egressSecretsKey([{ name: "A", placeholder: ph, facade: "cma", credentialId: "vcrd_1" }]), `secrets:A=${ph}`);
    const n = nb("A", { placeholder: ph });
    assert.equal(egressSecretsKey([n]), `secrets:v2:A=${ph}@${CRD}`);
    const withGit = { ...n, git: { username: "oauth2", hosts: ["gitlab.example.com"] } };
    assert.notEqual(egressSecretsKey([withGit]), egressSecretsKey([n]));
    assert.notEqual(egressSecretsKey([{ ...n, credentialId: "crd_BBBBBBBBBBBBBBBBBBBBBBBB" }]), egressSecretsKey([n]));
  });

  it("puts git's configuration in the environment: helper list reset, then a helper that prints the variable", () => {
    const b = nb("GITLAB_TOKEN", { git: { username: "oauth2", hosts: ["gitlab.example.com", "git.example.org"] } });
    const env = egressSecretsShellEnv([b]);
    assert.equal(env.GITLAB_TOKEN, b.placeholder);
    assert.equal(env.GIT_CONFIG_COUNT, "4");
    assert.equal(env.GIT_CONFIG_KEY_0, "credential.https://git.example.org.helper");
    assert.equal(env.GIT_CONFIG_VALUE_0, "");
    assert.equal(env.GIT_CONFIG_VALUE_1, `!f() { test "$1" = get || return 0; echo 'username=oauth2'; echo "password=$GITLAB_TOKEN"; }; f`);
    assert.equal(env.GIT_CONFIG_KEY_3, "credential.https://gitlab.example.com.helper");
    for (const v of Object.values(env)) assert.ok(!v.includes(SECRET));
    // A username outside the strict charset never reaches the environment.
    assert.deepEqual(gitHelperShellEnv([{ ...b, git: { username: "a b", hosts: ["gitlab.example.com"] } }]), {});
  });

  it("keeps facade placeholders stable for the same name and record", () => {
    const first = bindingsFor("oai", [{ name: "A", credentialId: "vcrd_1" }]);
    const again = bindingsFor("oai", [{ name: "A", credentialId: "vcrd_1" }, { name: "B", credentialId: "vcrd_2" }], first);
    assert.equal(again.find((b) => b.name === "A")!.placeholder, first[0]!.placeholder);
    assert.notEqual(again.find((b) => b.name === "B")!.placeholder, first[0]!.placeholder);
  });
});

describe("gateway substitution rules", () => {
  it("substitutes headers on allowed hosts only; another host gets the placeholder", async () => {
    const b = nb("K");
    const r = resolver({ K: ok(SECRET) });
    const allowed = await sent(await substituteEgressRequest(new Request("https://api.example.com/x", { headers: { authorization: `Bearer ${b.placeholder}` } }), [b], r));
    assert.equal(allowed.headers.get("authorization"), `Bearer ${SECRET}`);
    assert.ok(allowed.masks.includes(SECRET));
    assert.equal(allowed.headers.get("accept-encoding"), "gzip, br");
    const other = await substituteEgressRequest(new Request("https://evil.example.net/x", { headers: { authorization: `Bearer ${b.placeholder}` } }), [b], r);
    const o = await sent(other);
    assert.equal(o.headers.get("authorization"), `Bearer ${b.placeholder}`);
    assert.deepEqual(o.masks, []);
    assert.equal((other as { usage: Array<{ result: string }> }).usage[0]!.result, "host_not_allowed");
  });

  it("never substitutes to an IP address, another port, userinfo or plain HTTP, and does not even resolve", async () => {
    const b = nb("K");
    const r = resolver({ K: ok(SECRET, { hosts: ["api.example.com", "192.0.2.1"] }) });
    for (const url of ["https://192.0.2.1/x", "https://[2001:db8::1]/x", "https://api.example.com:8443/x", "http://api.example.com/x"]) {
      const out = await sent(await substituteEgressRequest(new Request(url, { headers: { "x-key": b.placeholder } }), [b], r));
      assert.equal(out.headers.get("x-key"), b.placeholder, url);
    }
    assert.equal(r.calls.length, 0);
    // Userinfo (a Request cannot carry it in Node; the gateway's URL can).
    assert.equal(unsubstitutableReason(new URL("https://u:p@api.example.com/x")), "userinfo in the URL");
    assert.equal(unsubstitutableReason(new URL("https://api.example.com:443/x")), null);
  });

  it("checks the host before the credential's state: a disallowed host never learns it is gone", async () => {
    const b = nb("K");
    const gone: EgressCredentialState = { ok: false, reason: "credential 'stripe' was deleted", networking: { type: "limited", allowed_hosts: ["api.example.com"] } };
    const r = resolver({ K: gone });
    const other = await sent(await substituteEgressRequest(new Request("https://elsewhere.example.net/", { headers: { "x-key": b.placeholder } }), [b], r));
    assert.equal(other.headers.get("x-key"), b.placeholder);
    const allowed = await substituteEgressRequest(new Request("https://api.example.com/", { headers: { "x-key": b.placeholder } }), [b], r);
    assert.ok(allowed instanceof Response);
    assert.equal(allowed.status, 502);
    assert.match(await allowed.text(), /\$K .*deleted/);
    // Hosts unknown (a facade credential deleted outright): the request fails, never sent pretending to work.
    const unknown = await substituteEgressRequest(new Request("https://elsewhere.example.net/", { headers: { "x-key": b.placeholder } }), [b], resolver({}));
    assert.ok(unknown instanceof Response && unknown.status === 502);
  });

  it("substitutes query parameter values only when allowed, encoded, never names or the path", async () => {
    const b = nb("K");
    const url = `https://api.example.com/v1/${b.placeholder}?a=1&key=${b.placeholder}&${b.placeholder}=x&b=%20`;
    const off = await sent(await substituteEgressRequest(new Request(url), [b], resolver({ K: ok(SECRET) })));
    assert.equal(off.url, url, "no query injection by default");
    const on = await sent(await substituteEgressRequest(new Request(url), [b], resolver({ K: ok(SECRET, { query: true }) })));
    const u = new URL(on.url);
    assert.equal(u.searchParams.get("key"), SECRET, "decoded back to the exact secret: & = # + % do not split or inject");
    assert.equal(u.searchParams.get("a"), "1");
    assert.equal([...u.searchParams.keys()].length, 4);
    assert.ok(u.pathname.includes(b.placeholder), "the path is never substituted");
    assert.ok(u.search.includes(`${b.placeholder}=x`), "a parameter name is never substituted");
    assert.ok(on.masks.includes(encodeURIComponent(SECRET)));
  });

  it("a placeholder only in a parameter name or the path is never resolved, counted or failed", async () => {
    const b = nb("K");
    const gone: EgressCredentialState = { ok: false, reason: "deleted", networking: { type: "limited", allowed_hosts: ["api.example.com"] } };
    for (const state of [ok(SECRET, { query: true }), gone]) {
      const r = resolver({ K: state });
      const url = `https://api.example.com/v1/${b.placeholder}?${b.placeholder}=1&a=b&flag`;
      const out = await substituteEgressRequest(new Request(url), [b], r);
      assert.ok(!(out instanceof Response), "not a 502");
      assert.equal(out.request.url, url);
      assert.deepEqual(out.masks, [], "nothing decrypted, nothing masked");
      assert.deepEqual(out.usage, [], "no usage point");
      assert.equal(r.calls.length, 0, "the resolver is skipped");
    }
  });

  it("substitutes inside Basic only for opted-in credentials and masks the exact Basic value", async () => {
    const b = nb("K");
    const basic = `Basic ${btoa(`oauth2:${b.placeholder}`)}`;
    const off = await sent(await substituteEgressRequest(new Request("https://api.example.com/", { headers: { authorization: basic } }), [b], resolver({ K: ok("secret-basic-123") })));
    assert.equal(off.headers.get("authorization"), basic);
    const on = await sent(await substituteEgressRequest(new Request("https://api.example.com/", { headers: { authorization: basic } }), [b], resolver({ K: ok("secret-basic-123", { basic: true }) })));
    const encoded = btoa("oauth2:secret-basic-123");
    assert.equal(on.headers.get("authorization"), `Basic ${encoded}`);
    assert.ok(on.masks.includes(encoded));
    // Its URL-encoded forms too (a redirect's query, a form body): base64's + / = are %-encoded there.
    const plusSlash = btoa("u:\xfb\xff\xbf-secret-basic");
    const withForms = await sent(await substituteEgressRequest(new Request("https://api.example.com/", { headers: { authorization: `Basic ${btoa(`u:${b.placeholder}`)}` } }), [b], resolver({ K: ok("\xfb\xff\xbf-secret-basic", { basic: true }) })));
    assert.match(plusSlash, /[+/=]/);
    assert.ok(withForms.masks.includes(encodeURIComponent(plusSlash)), "URL-encoded Basic value");
    assert.ok(withForms.masks.includes(encodeURIComponent(plusSlash).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())), "lowercase hex");
    // Only those (its own base64 and hex would add patterns, no protection): the secret's forms are masked anyway.
    assert.deepEqual(basicMaskForms(plusSlash), [plusSlash, encodeURIComponent(plusSlash), encodeURIComponent(plusSlash).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())]);
    assert.deepEqual(new Set(on.masks), new Set([...secretMaskForms("secret-basic-123"), ...basicMaskForms(encoded)]));
    // A secret under 8 characters (compat vaults allow it) is not masked, but the Basic value carrying it is.
    const short = await sent(await substituteEgressRequest(new Request("https://api.example.com/", { headers: { authorization: basic } }), [b], resolver({ K: ok("abc", { basic: true }) })));
    assert.deepEqual(short.masks, basicMaskForms(btoa("oauth2:abc")));
    assert.ok(short.masks.includes(btoa("oauth2:abc")));
    // A git helper turns it on for its binding.
    const git = { ...b, git: { username: "oauth2", hosts: ["api.example.com"] } };
    const viaGit = await sent(await substituteEgressRequest(new Request("https://api.example.com/", { headers: { authorization: basic } }), [git], resolver({ K: ok("secret-basic-123") })));
    assert.equal(viaGit.headers.get("authorization"), `Basic ${encoded}`);
  });

  it("pre-scans: a body without a placeholder skips the resolver; one with it resolves only that binding", async () => {
    const a = nb("A");
    const b = nb("B", { credentialId: "crd_BBBBBBBBBBBBBBBBBBBBBBBB" });
    const r = resolver({ A: ok(SECRET, { body: true }), B: ok(SECRET, { body: true }) });
    const none = await sent(await substituteEgressRequest(new Request("https://api.example.com/", { method: "POST", body: "hello" }), [a, b], r));
    assert.equal(none.body, "hello");
    assert.equal(r.calls.length, 0);
    const one = await sent(await substituteEgressRequest(new Request("https://api.example.com/", { method: "POST", body: `t=${a.placeholder}` }), [a, b], r));
    assert.equal(one.body, `t=${SECRET}`);
    assert.deepEqual(r.calls, [["A"]]);
  });

  it("resolves a renamed native variable (no name check) and reports a deleted one with its hosts", async () => {
    const env = { VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!" } as never;
    const tenantId = "ten_1";
    const sealed = await sealCredentialValue(env, tenantId, "v2", CRD, "native-value-123");
    const docs = new Map<string, Record<string, unknown>>([
      [`v2.credential ${CRD}`, { credential: { id: CRD, key: "stripe", env_name: "STRIPE_KEY", allowed_hosts: ["api.stripe.com"], inject: { header: true, query: false, body: false, basic: false }, sealed } }],
      ["v2.credential_tombstone crd_GONEGONEGONEGONEGONEGONE", { tombstone: { allowed_hosts: ["api.gone.com"] } }],
    ]);
    const tenant = { compatGetMany: async (ns: string, ids: string[]) => ids.map((id) => docs.get(`${ns} ${id}`) ?? null) };
    const renamed = nb("PAY_KEY");
    const gone = nb("OLD", { credentialId: "crd_GONEGONEGONEGONEGONEGONE", key: "old" });
    const states = await resolveEgressCredentials(env, tenant as never, tenantId, [renamed, gone]);
    const s = states.get(renamed.placeholder)!;
    assert.ok(s.ok);
    assert.equal(await s.open(), "native-value-123");
    const g = states.get(gone.placeholder)!;
    assert.ok(!g.ok);
    assert.deepEqual(g.networking, { type: "limited", allowed_hosts: ["api.gone.com"] });
    // Bound to its id: a value sealed for another record does not open.
    await assert.rejects(openCredentialValue(env, tenantId, "v2", "crd_OTHEROTHEROTHEROTHEROTH", sealed));
  });
});

describe("response masking", () => {
  const forms = secretMaskForms(SECRET);

  it("masks the raw, URL-encoded and JSON-escaped forms with a fixed marker", () => {
    for (const form of [SECRET, encodeURIComponent(SECRET), JSON.stringify(SECRET).slice(1, -1)]) assert.ok(forms.includes(form), form);
    const { bytes, fired } = maskChunks([enc.encode(`a ${SECRET} b ${encodeURIComponent(SECRET)} c`)], forms);
    assert.ok(fired);
    assert.equal(dec.decode(bytes), `a ${EGRESS_MASK_MARKER} b ${EGRESS_MASK_MARKER} c`);
  });

  it("masks across every chunk boundary and holds back only a possible prefix", () => {
    const text = `{"echo":"${SECRET}","n":1}`;
    const all = enc.encode(text);
    for (let cut = 1; cut < all.length; cut++) {
      const { bytes } = maskChunks([all.subarray(0, cut), all.subarray(cut)], forms);
      assert.equal(dec.decode(bytes), `{"echo":"${EGRESS_MASK_MARKER}","n":1}`, `cut at ${cut}`);
    }
    // A chunk that cannot start a secret is passed on whole before the stream ends (server-sent events keep flowing).
    const m = new ByteMasker(forms);
    assert.equal(dec.decode(m.push(enc.encode("data: hello\n\n"), false)), "data: hello\n\n");
    // A chunk ending in the start of a secret holds back exactly that start, and no more.
    assert.equal(dec.decode(m.push(enc.encode(`data: ${SECRET.slice(0, 6)}`), false)), "data: ");
    assert.equal(dec.decode(m.push(enc.encode(`${SECRET.slice(6)}\n\n`), false)), `${EGRESS_MASK_MARKER}\n\n`);
  });

  it("never emits a shorter match whose longer pattern completes in the next chunk", () => {
    const s1 = "abcdefgh";
    const s2 = "abcdefgh_tail_secret";
    const s3 = "xxabcdefgh_other";
    const text = `[${s2}] [${s1}] [${s3}] [${s1}.]`;
    const whole = dec.decode(maskChunks([enc.encode(text)], [s1, s2, s3]).bytes);
    assert.equal(whole, `[${EGRESS_MASK_MARKER}] [${EGRESS_MASK_MARKER}] [${EGRESS_MASK_MARKER}] [${EGRESS_MASK_MARKER}.]`);
    const all = enc.encode(text);
    for (let cut = 1; cut < all.length; cut++) {
      const split = dec.decode(maskChunks([all.subarray(0, cut), all.subarray(cut)], [s1, s2, s3]).bytes);
      assert.equal(split, whole, `cut at ${cut}`);
      for (let cut2 = cut + 1; cut2 < all.length; cut2 += 3) {
        assert.equal(dec.decode(maskChunks([all.subarray(0, cut), all.subarray(cut, cut2), all.subarray(cut2)], [s1, s2, s3]).bytes), whole, `cuts ${cut}/${cut2}`);
      }
    }
  });

  it("masks the lowercase-hex, form-encoded and Go-escaped forms", () => {
    const secret = "a<b>&c d+e/f=g";
    const f = secretMaskForms(secret);
    for (const form of [encodeURIComponent(secret).toLowerCase().replace(/[a-f0-9]/g, (c) => c), new URLSearchParams({ v: secret }).toString().slice(2), "a\\u003cb\\u003e\\u0026c d+e/f=g"]) {
      const echoed = maskChunks([enc.encode(`x ${form} y`)], f);
      assert.ok(echoed.fired, form);
    }
    const lower = encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    assert.ok(f.includes(lower));
    assert.equal(dec.decode(maskChunks([enc.encode(`?t=${lower}`)], f).bytes), `?t=${EGRESS_MASK_MARKER}`);
  });

  it("masks no form of a secret under 8 characters (its base64 and hex would be 8 or more)", () => {
    for (const v of ["0000", "prod", "1234567"]) assert.deepEqual(secretMaskForms(v), [], v);
    assert.ok(secretMaskForms("12345678").includes(Buffer.from("12345678").toString("hex")));
    assert.equal(maskChunks([enc.encode(`x ${Buffer.from("prod").toString("hex")} ${btoa("prod")} y`)], secretMaskForms("prod")).fired, false);
  });

  it("stays linear on a multi-megabyte body with hundreds of echoes, wherever the chunks split", () => {
    // A GitHub-token-shaped secret on a git request: its forms and the Basic value's.
    const pat = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const basicValue = btoa(`x-access-token:${pat}`);
    const patterns = [...secretMaskForms(pat), ...basicMaskForms(basicValue)];
    assert.ok(patterns.length <= 24, `${patterns.length} patterns`);
    const filler = "lorem ipsum dolor sit amet, consectetur adipiscing elit; ".repeat(4);
    const echoes = [pat, encodeURIComponent(pat), btoa(pat), Buffer.from(pat).toString("hex"), basicValue];
    const parts: string[] = [];
    const expected: string[] = [];
    let size = 0;
    for (let i = 0; size < 4 * 1024 * 1024; i++) {
      // 600 echoes in the first part (each used to rescan the rest of the body for every pattern), then filler.
      const echo = i < 600 ? echoes[i % echoes.length]! : null;
      parts.push(filler, echo ?? "");
      expected.push(filler, echo === null ? "" : EGRESS_MASK_MARKER);
      size += filler.length + (echo?.length ?? 0);
    }
    const all = enc.encode(parts.join(""));
    const want = expected.join("");
    const t0 = performance.now();
    const whole = maskChunks([all], patterns);
    const wholeMs = performance.now() - t0;
    assert.ok(whole.fired);
    assert.equal(dec.decode(whole.bytes), want);
    assert.ok(wholeMs < 5000, `whole body masked in ${wholeMs.toFixed(0)} ms`);
    for (const chunk of [1024, 4096, 7919, 65536]) {
      const chunks: Uint8Array[] = [];
      for (let o = 0; o < all.length; o += chunk) chunks.push(all.subarray(o, o + chunk));
      const t = performance.now();
      const split = maskChunks(chunks, patterns);
      const ms = performance.now() - t;
      assert.equal(dec.decode(split.bytes), want, `chunks of ${chunk}`);
      assert.ok(ms < 5000, `chunks of ${chunk} masked in ${ms.toFixed(0)} ms`);
    }
  });

  it("streams a large binary body past many long patterns quickly, unchanged and without copying clean chunks", () => {
    // xorshift32: deterministic pseudo-random bytes, as a git pack or an archive looks.
    let x = 0x9e3779b9;
    const rand = () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), x >>> 0);
    const secrets = Array.from({ length: 20 }, (_, i) => Array.from({ length: i === 0 ? 8192 : 8 + i * 7 }, () => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[rand() % 62]).join(""));
    const patterns = secrets.flatMap((v) => secretMaskForms(v));
    const body = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < body.length; i += 4) new DataView(body.buffer).setUint32(i, rand());
    const t0 = performance.now();
    const m = new ByteMasker(patterns);
    const out: Uint8Array[] = [];
    let zeroCopy = 0;
    for (let o = 0; o < body.length; o += 4096) {
      const res = m.push(body.subarray(o, o + 4096), o + 4096 >= body.length);
      // A chunk with nothing to mask goes on as it came (its own bytes, or the part before a held tail); only one
      // after a held tail (joined to it) is new memory.
      if (res.buffer === body.buffer) zeroCopy++;
      out.push(res);
    }
    assert.ok(zeroCopy > body.length / 4096 / 2, `${zeroCopy} of ${body.length / 4096} chunks passed on without a copy`);
    const ms = performance.now() - t0;
    assert.equal(m.fired, false);
    assert.equal(Buffer.compare(Buffer.concat(out), Buffer.from(body)), 0);
    assert.ok(ms < 5000, `2 MiB streamed in ${ms.toFixed(0)} ms`);
    // With echoes of several forms spliced in: the stream's output equals the whole body's, at several chunk sizes.
    const echoes = [secrets[0]!, btoa(secrets[3]!), Buffer.from(secrets[7]!).toString("hex").toUpperCase(), encodeURIComponent(secrets[19]!)];
    const pieces: Uint8Array[] = [];
    for (let i = 0; i < 64; i++) pieces.push(body.subarray(i * 32768, i * 32768 + 30000), enc.encode(echoes[i % echoes.length]!));
    const withEchoes = Buffer.concat(pieces);
    const whole = maskChunks([withEchoes], patterns);
    assert.ok(whole.fired);
    assert.equal(whole.bytes.length, withEchoes.length - pieces.reduce((n, p, i) => (i % 2 ? n + p.length - EGRESS_MASK_MARKER.length : n), 0));
    for (const chunk of [1000, 4096, 16411]) {
      const chunks: Uint8Array[] = [];
      for (let o = 0; o < withEchoes.length; o += chunk) chunks.push(withEchoes.subarray(o, o + chunk));
      const t = performance.now();
      const split = maskChunks(chunks, patterns);
      const splitMs = performance.now() - t;
      assert.equal(Buffer.compare(Buffer.from(split.bytes), Buffer.from(whole.bytes)), 0, `chunks of ${chunk}`);
      assert.ok(splitMs < 5000, `chunks of ${chunk} masked in ${splitMs.toFixed(0)} ms`);
    }
  });

  it("prefers the longer of overlapping forms and skips forms shorter than 8 characters", () => {
    const { bytes } = maskChunks([enc.encode("xx abcdefghij yy abcdefgh")], ["abcdefgh", "abcdefghij", "short"]);
    assert.equal(dec.decode(bytes), `xx ${EGRESS_MASK_MARKER} yy ${EGRESS_MASK_MARKER}`);
    const short = maskChunks([enc.encode("a short b")], ["short"]);
    assert.equal(short.fired, false);
  });

  it("masks headers (Location too), drops length, ETag and encoding, and sets the masked header", async () => {
    const res = new Response(JSON.stringify({ headers: { "X-Key": SECRET } }), {
      status: 302,
      headers: { "content-type": "application/json", location: `https://x.example.com/?t=${encodeURIComponent(SECRET)}`, etag: '"abc"', "content-length": "999" },
    });
    const out = await maskEgressResponse(res, forms);
    assert.equal(out.status, 302);
    assert.equal(out.headers.get("location"), `https://x.example.com/?t=${EGRESS_MASK_MARKER}`);
    assert.equal(out.headers.get("etag"), null);
    assert.equal(out.headers.get("content-length"), null);
    assert.equal(out.headers.get("x-camelrun-egress-masked"), "1");
    assert.equal(await out.text(), JSON.stringify({ headers: { "X-Key": EGRESS_MASK_MARKER } }));
  });

  it("masks every body type, binary ones (git's included) as a stream, and refuses undecodable encodings", async () => {
    for (const type of ["application/octet-stream", ""]) {
      const out = await maskEgressResponse(new Response(`x${SECRET}x`, { headers: type ? { "content-type": type, "content-length": "10" } : {} }), forms);
      assert.equal(await out.text(), `x${EGRESS_MASK_MARKER}x`, type || "untyped");
    }
    for (const type of ["application/x-git-upload-pack-result", "image/png", "application/zip", "application/pdf", "font/woff2"]) {
      const out = await maskEgressResponse(new Response(`x${SECRET}x`, { headers: { "content-type": type, "content-length": "10" } }), forms);
      assert.equal(await out.text(), `x${EGRESS_MASK_MARKER}x`, type);
      assert.equal(out.headers.get("content-length"), null);
    }
    const zstd = await maskEgressResponse(new Response(gzipSync(Buffer.from(SECRET)), { headers: { "content-type": "text/plain", "content-encoding": "zstd" } }), forms);
    assert.equal(zstd.status, 502);
    assert.equal(zstd.headers.get("x-camelrun-egress"), "mask_failed");
  });

  it("masks a body without Content-Length (chunked or compressed) whole, with the masked header", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(`{"echo":"${SECRET.slice(0, 9)}`));
        c.enqueue(enc.encode(`${SECRET.slice(9)}"}`));
        c.close();
      },
    });
    const out = await maskEgressResponse(new Response(stream, { headers: { "content-type": "application/json", "content-encoding": "gzip" } }), forms);
    assert.equal(out.headers.get("x-camelrun-egress-masked"), "1");
    assert.equal(out.headers.get("content-encoding"), null);
    assert.equal(await out.text(), `{"echo":"${EGRESS_MASK_MARKER}"}`);
  });

  it("streams a slow body of unknown length after a short wait, and NDJSON at once", async () => {
    let close!: () => void;
    const slow = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(`one ${SECRET} `));
        close = () => {
          c.enqueue(enc.encode(`two ${SECRET}`));
          c.close();
        };
      },
    });
    const t0 = Date.now();
    const out = await maskEgressResponse(new Response(slow, { headers: { "content-type": "text/plain" } }), forms);
    assert.ok(Date.now() - t0 < 5000, "headers go before the body ends");
    assert.equal(out.headers.get("x-camelrun-egress-masked"), null, "not known when the headers go");
    close();
    assert.equal(await out.text(), `one ${EGRESS_MASK_MARKER} two ${EGRESS_MASK_MARKER}`);
    let closeNd!: () => void;
    const nd = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode("{}\n")); closeNd = () => c.close(); } });
    const t1 = Date.now();
    const ndOut = await maskEgressResponse(new Response(nd, { headers: { "content-type": "application/x-ndjson" } }), forms);
    assert.ok(Date.now() - t1 < 1000, "an NDJSON stream is never buffered");
    closeNd();
    assert.equal(await ndOut.text(), "{}\n");
  });

  it("streams an event stream through the masker without the masked header", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(`data: ${SECRET.slice(0, 5)}`));
        c.enqueue(enc.encode(`${SECRET.slice(5)}\n\n`));
        c.close();
      },
    });
    const out = await maskEgressResponse(new Response(stream, { headers: { "content-type": "text/event-stream" } }), forms);
    assert.equal(out.headers.get("x-camelrun-egress-masked"), null);
    assert.equal(await out.text(), `data: ${EGRESS_MASK_MARKER}\n\n`);
  });

  it("masks base64 (standard, URL-safe, at any alignment) and hex forms", () => {
    const bytes = enc.encode(SECRET);
    for (let pre = 0; pre < 4; pre++) {
      for (const tail of ["", "!", "!?"]) {
        const whole = Buffer.concat([Buffer.alloc(pre, 0x41), Buffer.from(bytes), Buffer.from(tail)]);
        for (const text of [whole.toString("base64"), whole.toString("base64url")]) {
          const { bytes: out, fired } = maskChunks([enc.encode(`{"b":"${text}"}`)], forms);
          assert.ok(fired, `base64 at offset ${pre} with tail ${tail.length}`);
          const masked = dec.decode(out);
          // What is left decodes to at most a couple of the secret's edge bytes: never the secret.
          assert.ok(!Buffer.from(masked.slice(6, -2).replaceAll(EGRESS_MASK_MARKER, ""), "base64").toString("latin1").includes(SECRET.slice(2, -2)));
        }
      }
    }
    for (const hex of [Buffer.from(bytes).toString("hex"), Buffer.from(bytes).toString("hex").toUpperCase()]) {
      assert.equal(dec.decode(maskChunks([enc.encode(`h=${hex};`)], forms).bytes), `h=${EGRESS_MASK_MARKER};`);
    }
  });

  it("passes a large random binary body byte for byte through the streaming masker", async () => {
    const pack = new Uint8Array(3 * 1024 * 1024);
    for (let o = 0; o < pack.length; o += 65536) crypto.getRandomValues(pack.subarray(o, o + 65536));
    const chunks: Uint8Array[] = [];
    for (let o = 0; o < pack.length; o += 16384 + (o % 7)) chunks.push(pack.subarray(o, Math.min(pack.length, o + 16384 + (o % 7))));
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } });
    const out = await maskEgressResponse(new Response(stream, { headers: { "content-type": "application/x-git-upload-pack-result" } }), forms);
    assert.deepEqual(new Uint8Array(await out.arrayBuffer()), pack);
    assert.equal(out.headers.get("x-camelrun-egress-masked"), null);
  });

  it("refuses a WebSocket upgrade to a substituted request (502) and closes its socket; passes one otherwise", async () => {
    const calls: string[] = [];
    const socket = { accept: () => calls.push("accept"), close: (code?: number) => calls.push(`close ${code}`) };
    const upgrade = () => Object.assign(new Response(null, { status: 200 }), { webSocket: socket });
    const refused = await maskEgressResponse(upgrade(), forms);
    assert.equal(refused.status, 502);
    assert.equal(refused.headers.get("x-camelrun-egress"), "mask_failed");
    assert.deepEqual(calls, ["accept", "close 1011"]);
    const untouched = upgrade();
    assert.equal(await maskEgressResponse(untouched, []), untouched);
  });

  it("returns the response as it is when nothing was substituted", async () => {
    const res = new Response("plain", { headers: { etag: '"e"' } });
    assert.equal(await maskEgressResponse(res, []), res);
  });
});

describe("attachments, merge and children", () => {
  function fakeTenant(records: NativeCredentialRecord[]) {
    const docs = new Map<string, Record<string, unknown>>();
    for (const r of records) {
      docs.set(`v2.credential_key ${r.key}`, { credential_id: r.id });
      docs.set(`v2.credential ${r.id}`, { credential: r });
    }
    return { compatGetMany: async (ns: string, ids: string[]) => ids.map((id) => docs.get(`${ns} ${id}`) ?? null) };
  }
  const rec = (key: string, id: string, hosts: string[], env_name = key.toUpperCase()): NativeCredentialRecord => ({
    id, key, env_name, allowed_hosts: hosts, inject: { header: true, query: false, body: false, basic: false },
    description: null, metadata: {}, created_at: 1, updated_at: 1, rotated_at: 1, sealed: "sealed-not-a-value",
  });
  const stripe = rec("stripe", "crd_STRIPESTRIPESTRIPESTRIP", ["api.stripe.com"]);
  const gitlab = rec("gitlab", "crd_GITLABGITLABGITLABGITL", ["gitlab.example.com", "*.gitlab-cdn.example.com"], "GITLAB_TOKEN");
  const ctx = { env: {} as never, tenantId: "ten_1", tenant: fakeTenant([stripe, gitlab]) as never };

  it("validates attachment lists", () => {
    assert.deepEqual(normalizeCredentialAttachments(["stripe"]), [{ credential: "stripe" }]);
    assert.throws(() => normalizeCredentialAttachments([{ credential: null }]), /needs `env`/);
    assert.throws(() => normalizeCredentialAttachments([{ credential: "a", env: "X" }, { credential: "b", env: "X" }]), /twice/);
    assert.throws(() => normalizeCredentialAttachments([{ credential: "a", git: { username: "a b" } }]), /git.username/);
    assert.throws(() => normalizeCredentialAttachments([{ credential: "bad key" }]), /credential key/);
    assert.equal(normalizeCredentialAttachments([]), null);
  });

  it("merges agent over definition by variable, removes with null, keeps placeholders, refuses unknown and unreachable", async () => {
    const network = { allowedHosts: ["api.stripe.com", "gitlab.example.com"] };
    const first = await resolveNativeBindings(ctx, { definition: [{ credential: "stripe" }, { credential: "gitlab", git: { username: "oauth2" } }] }, { network });
    assert.deepEqual(first.map((b) => [b.name, b.key, b.git?.hosts]), [["GITLAB_TOKEN", "gitlab", ["gitlab.example.com"]], ["STRIPE", "stripe", undefined]]);
    const merged = await resolveNativeBindings(ctx, { definition: [{ credential: "stripe" }, { credential: "gitlab" }], agent: [{ env: "GITLAB_TOKEN", credential: null }, { credential: "stripe", env: "PAY" }] }, { network, previous: first });
    assert.deepEqual(merged.map((b) => b.name), ["PAY", "STRIPE"]);
    assert.equal(merged.find((b) => b.name === "STRIPE")!.placeholder, first.find((b) => b.name === "STRIPE")!.placeholder, "same variable and record: same placeholder");
    await assert.rejects(resolveNativeBindings(ctx, { agent: [{ credential: "nope" }] }, {}), /credential_not_found|not found/);
    await assert.rejects(resolveNativeBindings(ctx, { agent: [{ credential: "stripe" }] }, { network: { allowedHosts: ["example.org"] } }), (e: Error & { code?: string }) => e.code === "credential_hosts_unreachable");
    await assert.rejects(resolveNativeBindings(ctx, { agent: [{ credential: "stripe" }] }, { sandboxEnv: { STRIPE: "x" } }), (e: Error & { code?: string }) => e.code === "credential_env_conflict");
  });

  it("reaches wildcard hosts through overlapping network patterns", () => {
    assert.equal(credentialHostReachable("*.example.com", { allowedHosts: ["api.example.com"] }), true);
    assert.equal(credentialHostReachable("*.example.com", { allowedHosts: ["*.example.com"] }), true);
    assert.equal(credentialHostReachable("api.example.com", { allowedHosts: ["*.example.com"] }), true);
    assert.equal(credentialHostReachable("api.example.com", { allowedHosts: ["example.com"] }), false);
    assert.equal(credentialHostReachable("api.example.com", { allowedHosts: [], blockedHosts: ["x.com"] }), true);
    // A denylist that blocks the rule's host, or covers the wildcard.
    assert.equal(credentialHostReachable("api.example.com", { allowedHosts: [], blockedHosts: ["api.example.com"] }), false);
    assert.equal(credentialHostReachable("api.example.com", { allowedHosts: [], blockedHosts: ["*.example.com"] }), false);
    assert.equal(credentialHostReachable("*.a.example.com", { allowedHosts: [], blockedHosts: ["*.example.com"] }), false);
    assert.equal(credentialHostReachable("*.example.com", { allowedHosts: [], blockedHosts: ["*.example.com"] }), false);
    assert.equal(credentialHostReachable("*.example.com", { allowedHosts: [], blockedHosts: ["api.example.com"] }), true, "other subdomains stay reachable");
  });

  it("refuses a denylist that blocks every host, and leaves blocked hosts out of the git helper", async () => {
    await assert.rejects(resolveNativeBindings(ctx, { agent: [{ credential: "stripe" }] }, { network: { allowedHosts: [], blockedHosts: ["api.stripe.com"] } }), (e: Error & { code?: string }) => e.code === "credential_hosts_unreachable");
    const two = rec("two", "crd_TWOTWOTWOTWOTWOTWOTWOTW", ["git.example.com", "mirror.example.com"]);
    const c2 = { ...ctx, tenant: fakeTenant([two]) as never };
    const out = await resolveNativeBindings(c2, { agent: [{ credential: "two", git: { username: "oauth2" } }] }, { network: { allowedHosts: [], blockedHosts: ["mirror.example.com"] } });
    assert.deepEqual(out[0]!.git?.hosts, ["git.example.com"]);
  });

  it("gives children their definition's credentials or the parent's, with their own placeholders", async () => {
    const parent = [nb("STRIPE", { credentialId: stripe.id, key: "stripe" }), { name: "VAULT_X", placeholder: newEgressPlaceholder(), facade: "cma" as const, credentialId: "vcrd_1" }];
    const inline = await childEgressSecrets(ctx, parent, null, null);
    assert.deepEqual(inline?.map((b) => b.name), ["STRIPE", "VAULT_X"]);
    const def = await childEgressSecrets(ctx, parent, { credentials: [{ credential: "gitlab" }] }, { allowedHosts: ["gitlab.example.com"] });
    assert.deepEqual(def?.map((b) => b.name), ["GITLAB_TOKEN", "VAULT_X"], "a definition child: its definition's native credentials and the session's vault bindings");
    // The child's AgentDO rebinds: never the parent's placeholder; its own kept across delegations.
    const rebound = rebindPlaceholders(inline!, undefined);
    for (const b of rebound) assert.ok(!parent.some((p) => p.placeholder === b.placeholder));
    const again = rebindPlaceholders(inline!, rebound);
    assert.deepEqual(again.map((b) => b.placeholder), rebound.map((b) => b.placeholder));
    // A child from before this rule (it stored its parent's placeholders) gets new ones.
    const legacy = rebindPlaceholders(inline!, inline!);
    for (const b of legacy) assert.ok(!parent.some((p) => p.placeholder === b.placeholder));
    // A child named for a definition that is gone (passed as {}): none of the parent's native credentials.
    const missing = await childEgressSecrets(ctx, parent, {}, null);
    assert.deepEqual(missing?.map((b) => b.name), ["VAULT_X"]);
    // The parent's own GitHub repos (githubRepos): an inline child keeps them without GH_TOKEN; a definition child, or
    // one whose definition is gone, never gets them. A session's repo binding (not the parent's githubRepos) stays.
    const own = { name: "CMA_GITHUB_TOKEN_OWN", placeholder: newEgressPlaceholder(), facade: "cma" as const, credentialId: "sesrsc_OWNOWNOWNOWNOWNOWNOWNOWNO", kind: "github" as const, ghEnv: true as const };
    const session = { name: "CMA_GITHUB_TOKEN_SES", placeholder: newEgressPlaceholder(), facade: "cma" as const, credentialId: "sesrsc_SESSIONSESSIONSESSIONS", kind: "github" as const };
    const withRepos = [...parent, own, session];
    const inlineRepos = await childEgressSecrets(ctx, withRepos, null, null, null, [own.credentialId]);
    assert.deepEqual(inlineRepos?.map((b) => [b.name, Boolean(b.ghEnv)]), [["STRIPE", false], ["VAULT_X", false], ["CMA_GITHUB_TOKEN_OWN", false], ["CMA_GITHUB_TOKEN_SES", false]]);
    // A CMA session parent (its roster: keepSessionGitHub) passes its session repo bindings to a definition child.
    const defRepos = await childEgressSecrets(ctx, withRepos, { credentials: [{ credential: "gitlab" }] }, { allowedHosts: ["gitlab.example.com"] }, null, [own.credentialId], true);
    assert.deepEqual(defRepos?.map((b) => b.name), ["CMA_GITHUB_TOKEN_SES", "GITLAB_TOKEN", "VAULT_X"]);
    const goneRepos = await childEgressSecrets(ctx, withRepos, {}, null, null, [own.credentialId], true);
    assert.deepEqual(goneRepos?.map((b) => b.name), ["CMA_GITHUB_TOKEN_SES", "VAULT_X"]);
    // Any other parent: no GitHub binding goes to a definition child.
    const defNoSession = await childEgressSecrets(ctx, withRepos, { credentials: [{ credential: "gitlab" }] }, { allowedHosts: ["gitlab.example.com"] }, null, [own.credentialId]);
    assert.deepEqual(defNoSession?.map((b) => b.name), ["GITLAB_TOKEN", "VAULT_X"]);
    // Two hops: a native agent with githubRepos -> inline delegate (inherits the repo binding, knows no repo ids) ->
    // definition swarm/workflow worker (child-runner passes the inline child's empty githubRepos): never the grandparent's repos.
    const hop1 = await childEgressSecrets(ctx, [parent[0]!, own], null, null, null, [own.credentialId]);
    assert.deepEqual(hop1?.map((b) => b.name), ["STRIPE", "CMA_GITHUB_TOKEN_OWN"]);
    const hop2 = await childEgressSecrets(ctx, hop1!, { credentials: [{ credential: "gitlab" }] }, { allowedHosts: ["gitlab.example.com"] }, null, []);
    assert.deepEqual(hop2?.map((b) => b.name), ["GITLAB_TOKEN"]);
    assert.equal(await childEgressSecrets(ctx, hop1!, {}, null, null, []), null);
    // The child's sandbox.env may not set a bound variable.
    await assert.rejects(childEgressSecrets(ctx, parent, null, null, { STRIPE: "x" }), (e: Error & { code?: string }) => e.code === "credential_env_conflict");
    await assert.rejects(childEgressSecrets(ctx, parent, { credentials: [{ credential: "gitlab" }] }, { allowedHosts: ["gitlab.example.com"] }, { GITLAB_TOKEN: "x" }), (e: Error & { code?: string }) => e.code === "credential_env_conflict");
  });

  it("combines facade and native bindings: one variable once, at most 64", () => {
    const facade = [{ name: "A", placeholder: newEgressPlaceholder(), facade: "cma" as const, credentialId: "vcrd_1" }];
    assert.throws(() => combineBindings(facade, [nb("A")]), (e: Error & { code?: string }) => e.code === "credential_env_conflict");
    assert.deepEqual(combineBindings(facade, [nb("B")]).map((b) => b.name), ["A", "B"]);
    const many = Array.from({ length: 64 }, (_, i) => nb(`N${i}`));
    assert.throws(() => combineBindings(facade, many), /at most 64/);
    assert.equal(attachesCredential([{ credential: null, env: "X" }]), false);
    assert.equal(attachesCredential([{ credential: "a" }]), true);
    assert.equal(attachesCredential(null), false);
  });

  it("confirms an AgentDO stored the bindings and attachments, and recognizes code from before v2 bindings", () => {
    const b = [nb("A")];
    assert.doesNotThrow(() => assertCredentialsConfirmed({ egressSecrets: b, credentials: [{ credential: "stripe" }] }, b, [{ credential: "stripe" }]));
    assert.doesNotThrow(() => assertCredentialsConfirmed({}, [], null));
    assert.throws(() => assertCredentialsConfirmed({}, b, undefined), (e: Error & { code?: string }) => e.code === "sandbox_policy_unconfirmed");
    assert.throws(() => assertCredentialsConfirmed({ egressSecrets: b }, b, [{ credential: "stripe" }]), (e: Error & { code?: string }) => e.code === "sandbox_policy_unconfirmed");
    assert.equal(isPreNativeBindingRejection(new Error("`egressSecrets[0]` facade must be cma or oai")), true);
    assert.equal(isPreNativeBindingRejection(new Error("`egressSecrets[0]` facade must be cma, oai or v2")), false);
    assert.equal(isPreNativeBindingRejection(new Error("something else")), false);
  });

  it("an unconfirmed policy's 503 never shows a placeholder", () => {
    const ph = newEgressPlaceholder();
    try {
      assertSandboxPolicyConfirmed("the workspace VM", { networkKey: `allow:httpbin.org|secrets:v2:K=${ph}@${CRD}`, accessKey: "" }, { networkKey: "", accessKey: "" });
      assert.fail("expected a throw");
    } catch (err) {
      assert.equal((err as { code?: string }).code, "sandbox_policy_unconfirmed");
      assert.ok(!(err as Error).message.includes(ph), (err as Error).message);
      assert.ok(!(err as Error).message.includes("camelrun_ph_"));
    }
  });

  it("never renders a value, sealed value or placeholder; agent reads strip egressSecrets", () => {
    const shown = JSON.stringify(renderCredential(stripe));
    assert.ok(!shown.includes("sealed"));
    const view = redactAgentConfigFields({ egressSecrets: [nb("A")], credentials: [{ credential: "stripe" }] } as never) as Record<string, unknown>;
    assert.equal(view.egressSecrets, undefined);
    assert.deepEqual(view.credentials, [{ credential: "stripe" }]);
  });
});

describe("facade records sealed before the credentials core still open (fixtures)", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/proxied-credentials-sealed.json", import.meta.url), "utf8")) as {
    vaultSecret: string;
    tenantId: string;
    records: Array<{ prefix: "cma" | "oai"; id: string; value: string; sealed: string }>;
  };
  const env = { VAULT_SECRET: fixture.vaultSecret } as never;

  it("opens through credentials/store.ts and the gateway resolver", async () => {
    for (const r of fixture.records) {
      assert.equal(await openCredentialValue(env, fixture.tenantId, r.prefix, r.id, r.sealed), r.value);
      const tenant = {
        compatGetMany: async (ns: string, ids: string[]) => ids.map((id) => (ns === `${r.prefix}.vault_credential` && id === r.id
          ? { credential: { id: r.id, auth_type: "environment_variable", secret_name: "FIXTURE_KEY", networking: { type: "limited", allowed_hosts: ["api.example.com"] }, injection_location: { header: true, body: false }, sealed: r.sealed, archived_at: null } }
          : null)),
      };
      const b: EgressSecretBinding = { name: "FIXTURE_KEY", placeholder: newEgressPlaceholder(), facade: r.prefix, credentialId: r.id };
      const s = (await resolveEgressCredentials(env, tenant as never, fixture.tenantId, [b])).get(b.placeholder)!;
      assert.ok(s.ok, r.prefix);
      assert.equal(await s.open(), r.value);
      // A facade binding still checks its name (a renamed facade credential is not this variable).
      const renamed = (await resolveEgressCredentials(env, tenant as never, fixture.tenantId, [{ ...b, name: "OTHER" }])).get(b.placeholder)!;
      assert.equal(renamed.ok, false);
    }
  });
});

describe("who may manage and attach credentials (lib/scopes.ts)", () => {
  const member = { kind: "tenant" as const, tenantId: "ten_1", keyId: "key_m", scopes: ["member"], memberGrant: true as const };
  it("withholds credential scopes from a member's session key, and lets no member mint them", () => {
    for (const s of ["credential:read", "credential:write", "credential:*"]) {
      assert.equal(scopeGrants(["member"], s, true), false, s);
      assert.throws(() => assertCanMintScopes({ ...member, scopes: ["member", "tokens:write"] }, [s]), /Members cannot mint/, s);
    }
    assert.equal(hasScope(member, ["credential:read", "credential:write"]), false);
    // Members keep everything else they had (agents, providers).
    assert.equal(scopeGrants(["member"], "agent:admin", true), true);
    assert.equal(scopeGrants(["member"], "provider:write", true), true);
    // An admin's key and a key minted with the scope hold it.
    assert.equal(scopeGrants(["*"], "credential:write"), true);
    assert.equal(scopeGrants(["credential:read"], "credential:read"), true);
    assert.equal(scopeGrants(["credential:*"], "credential:write"), true);
  });

  it("refuses OAuth tokens and agent tokens on the credential routes", () => {
    const oauth = { kind: "oauth" as const, tenantId: "ten_1", keyId: "grant_1", scopes: ["*"] };
    assert.throws(() => assertTenantScope(oauth, ["credential:read", "credential:write"], { disallowOAuth: true }), /OAuth tokens cannot/);
    assert.throws(() => assertTenantScope({ kind: "agent", tenantId: "ten_1", agentId: "agt_1", scopes: [] } as never, "credential:read"), /Agent-scoped/);
    const routes = readFileSync(new URL("../worker/src/credential-routes.ts", import.meta.url), "utf8");
    const registrations = routes.match(/app\.(get|put|delete|post)\(/g) ?? [];
    assert.ok(registrations.length >= 5);
    assert.equal((routes.match(/disallowOAuth: true/g) ?? []).length, registrations.length, "every credential route refuses OAuth");
  });
});

describe("native credential writes are atomic in the TenantDO", () => {
  const env = { VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!" } as never;
  function tenant(over: Record<string, unknown> = {}) {
    const docs = new Map<string, Record<string, unknown>>();
    const calls: string[] = [];
    const t = {
      calls,
      docs,
      compatGet: async (ns: string, id: string) => docs.get(`${ns} ${id}`) ?? null,
      compatList: async () => ({ docs: [], next: null }),
      compatPut: async (ns: string, id: string, doc: Record<string, unknown>) => {
        calls.push(`put ${ns}`);
        docs.set(`${ns} ${id}`, doc);
        return { createdAt: 1, updatedAt: 1, written: true };
      },
      compatDelete: async (ns: string) => {
        calls.push(`delete ${ns}`);
        return true;
      },
      nativeCredentialCreate: async (key: string, record: { id: string }) => {
        calls.push("create");
        const claim = docs.get(`v2.credential_key ${key}`);
        if (claim && docs.get(`v2.credential ${String(claim.credential_id)}`)) return false;
        docs.set(`v2.credential_key ${key}`, { credential_id: record.id });
        docs.set(`v2.credential ${record.id}`, { credential: record });
        return true;
      },
      nativeCredentialDelete: async (key: string, id: string) => {
        calls.push("delete");
        if (docs.get(`v2.credential_key ${key}`)?.credential_id !== id) return false;
        docs.delete(`v2.credential ${id}`);
        docs.delete(`v2.credential_key ${key}`);
        return true;
      },
      ...over,
    };
    return t;
  }
  const input = { value: "value-12345", envName: "K_KEY", allowedHosts: ["api.example.com"] };

  it("creates and deletes through one TenantDO call each; a dangling claim does not block the key", async () => {
    const t = tenant();
    const ctx = { env, tenantId: "ten_1", tenant: t as never };
    // A claim left without its record (an interrupted write from before): the create takes it over.
    t.docs.set("v2.credential_key k", { credential_id: "crd_DANGLINGDANGLINGDANGLIN" });
    const { record, created } = await putCredential(ctx, "k", input, "key:1");
    assert.ok(created);
    assert.deepEqual(t.calls.filter((c) => !c.includes("audit")), ["create"]);
    t.calls.length = 0;
    await deleteCredential(ctx, "k", "key:1");
    assert.deepEqual(t.calls.filter((c) => !c.includes("audit")), ["delete"]);
    assert.equal(t.docs.get(`v2.credential ${record.id}`), undefined);
  });

  it("a delete that lost a race is a 409, and an object without the methods a 503 (never non-atomic)", async () => {
    const raced = tenant({ nativeCredentialDelete: async () => false });
    const ctx = { env, tenantId: "ten_1", tenant: raced as never };
    await putCredential(ctx, "k", input, "key:1");
    await assert.rejects(deleteCredential(ctx, "k", "key:1"), (e: Error & { code?: string }) => e.code === "credential_changed");
    const old = tenant({
      nativeCredentialCreate: async () => { throw new TypeError("The RPC receiver does not implement the method \"nativeCredentialCreate\"."); },
    });
    await assert.rejects(putCredential({ env, tenantId: "ten_1", tenant: old as never }, "k", input, "key:1"), (e: Error & { code?: string }) => e.code === "sandbox_policy_unconfirmed");
    assert.ok(!old.calls.some((c) => c.startsWith("put v2.credential")), "no fallback to separate writes");
  });
});
