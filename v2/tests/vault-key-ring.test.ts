import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { openSecret, openSecretBound, resealSecret, resealSecretBound, sealSecret, sealSecretBound,
  vaultKeyId, vaultKeys, vaultMacHex, verifyVaultMacHex, type VaultEnv } from "../worker/src/crypto.ts";
import { mintCsrfToken, verifyCsrfToken, CSRF_TTL_MS } from "../worker/src/oauth.ts";
import { signMediaUrlParams, verifyMediaUrlSignature } from "../worker/src/svg-render.ts";
import { configNeedsHeaderRotation, openToolHeaders, resealToolHeader, sealConfigHeaders } from "../worker/src/lib/tool-header-seal.ts";
import { mintAccessKeyId, verifiedAccessKeyTenant } from "../worker/src/compat/agentcore/caller.ts";
import { ApiError, type Env } from "../worker/src/types.ts";

const key = () => randomBytes(32).toString("base64url");
const A = key(), B = key(), text = key(), independent = key();
const current = { VAULT_SECRET: A };
const dual = { ...current, VAULT_SECRET_NEXT: B };
const next = { ...dual, VAULT_SEAL_KEY: "next" };
const promoted = { VAULT_SECRET: B, VAULT_SECRET_NEXT: A };
const fp = (s: string) => createHash("sha256").update("camelrun-vault-key-id-v1\0" + s).digest("hex").slice(0, 16);
const hash = (s: string) => createHash("sha256").update(s).digest();
const mac = (k: Buffer | string, m: string) => createHmac("sha256", k).update(m);
const asEnv = (env: VaultEnv) => env as Env;
const binding = { tenantId: "tenant", clientId: "client", redirectUri: "https://example.test/return", codeChallenge: "challenge", resource: null };
const owner = { kind: "tool", name: "hook" } as const;
const header = async (env: VaultEnv) => (await sealConfigHeaders(env, "tenant", { tools: [{ name: "hook", headers: { Auth: text } }] })).tools[0]!.headers.Auth;

// Independent reference for the original AES-GCM layout, including the appended 16-byte authentication tag.
function legacy(secret: string, aad?: string) {
  const iv = Buffer.alloc(12, 37);
  const cipher = createCipheriv("aes-256-gcm", hash("camelrun-vault-v2:" + secret), iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return [aad === undefined ? "v1" : "b1", iv.toString("base64url"), ct.toString("base64url")].join(".");
}

test("the current slot preserves the original ciphertext and signed bytes", async t => {
  t.mock.method(crypto, "getRandomValues", (bytes: Uint8Array) => bytes.fill(37));
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  for (const config of [current, dual]) {
    const keys = vaultKeys(config);
    assert.ok(await sealSecret(text, keys) === legacy(A));
    assert.ok(await sealSecretBound(text, keys, "bind") === legacy(A, "bind"));
    assert.ok(await header(config) === "crsh1.vs1." + legacy(A, "camelrun-tool-header:vs1:tenant:auth"));
    assert.ok(await vaultMacHex(keys, "purpose", text) === mac(hash("camelrun-vault-mac:purpose:" + A), text).digest("hex"));
    const nonce = Buffer.alloc(18, 37).toString("base64url"), exp = Date.now() + CSRF_TTL_MS;
    const csrf = await mintCsrfToken(asEnv(config), binding);
    assert.ok(csrf.token === `${nonce}.${exp}.${mac(A, `oauth-csrf:${nonce}:${exp}:tenant:client:https://example.test/return:challenge:`).digest("base64url")}`);
    const media = await signMediaUrlParams(config, "image", "tenant");
    assert.ok(media.sig === mac(A, `camelrun-media-v2:image:tenant:${media.exp}`).digest("hex"));
  }
});

test("legacy and tagged secrets open across slots and promotion", async () => {
  const ring = vaultKeys(next);
  assert.equal(await vaultKeyId(B), fp(B));
  for (const cfg of [dual, next, promoted]) {
    for (const k of [A, B]) {
      assert.ok(await openSecret(await sealSecret(text, k), vaultKeys(cfg)) === text);
      assert.ok(await openSecretBound(await sealSecretBound(text, k, ""), vaultKeys(cfg), "") === text);
      const h = await header({ VAULT_SECRET: k });
      assert.ok((await openToolHeaders(cfg, "tenant", owner, { Auth: h }))?.Auth === text);
    }
    const v = await sealSecret(text, ring), b = await sealSecretBound(text, ring, "bound"), h = await header(next);
    assert.ok(v.startsWith("v2." + fp(B) + ".") && b.startsWith("b2." + fp(B) + ".") && h.startsWith("crsh1." + fp(B) + ".b1."));
    assert.ok(await openSecret(v, vaultKeys(cfg)) === text && await openSecretBound(b, vaultKeys(cfg), "bound") === text);
    assert.ok((await openToolHeaders(cfg, "tenant", owner, { Auth: h }))?.Auth === text);
  }
});

test("a tagged value with its key id stripped does not open", async () => {
  const keys = vaultKeys(next), id = await vaultKeyId(B);
  const v = await sealSecret(text, keys), b = await sealSecretBound(text, keys, "bound"), h = await header(next);
  assert.ok(v.startsWith(`v2.${id}.`) && b.startsWith(`b2.${id}.`) && h.startsWith(`crsh1.${id}.b1.`));
  const strippedV = v.replace(`v2.${id}.`, "v1."), strippedB = b.replace(`b2.${id}.`, "b1.");
  const strippedH = h.replace(`crsh1.${id}.`, "crsh1.vs1.");
  const safeError = (err: Error) => [A, B, text, v, b, h, strippedV, strippedB, strippedH].every(s => !err.message.includes(s));
  for (const cfg of [next, dual, promoted]) {
    await assert.rejects(openSecret(strippedV, vaultKeys(cfg)), safeError);
    await assert.rejects(openSecretBound(strippedB, vaultKeys(cfg), "bound"), safeError);
    await assert.rejects(openToolHeaders(cfg, "tenant", owner, { Auth: strippedH }), safeError);
  }
});

test("opens authenticate the family, fingerprint, ciphertext and binding", async () => {
  const keys = vaultKeys(next), v = await sealSecret(text, keys), b = await sealSecretBound(text, keys, "bound");
  const unknown = await sealSecret(text, independent);
  const foreignHeader = await header(next);
  async function rejects(p: Promise<unknown>, code?: string) {
    await assert.rejects(p, (err: Error) => [v, b, text, A, B, independent, unknown, foreignHeader].every(secret => !err.message.includes(secret))
      && (!code || err instanceof ApiError && err.code === code));
  }
  await rejects(openSecret(unknown, keys));
  await rejects(openSecret(v, A), "vault_key_missing");
  await rejects(openToolHeaders(current, "tenant", owner, { Auth: foreignHeader }), "tool_header_key_unknown");
  await rejects(openSecret(v.replace(fp(B), fp(A)), keys));
  const parts = b.split("."); parts[3] = (parts[3]![0] === "A" ? "B" : "A") + parts[3]!.slice(1);
  await rejects(openSecretBound(parts.join("."), keys, "bound"));
  await rejects(openSecretBound(b, keys, "different"));
  await rejects(openSecret(b, keys));
  await rejects(openSecretBound(v, keys, "bound"));
});

test("invalid seal selection falls back to current and logs once without configuration values", t => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const env of [{ ...current, VAULT_SEAL_KEY: "next" }, { ...dual, VAULT_SEAL_KEY: text }]) {
    const keys = vaultKeys(env);
    assert.ok(keys.seal === "current" && keys.warning);
  }
  assert.equal(warn.mock.callCount(), 1);
  assert.ok([A, B, text].every(s => !JSON.stringify(warn.mock.calls).includes(s)));
  assert.equal(vaultKeys({ ...dual, VAULT_SEAL_KEY: "" }).seal, "current");
});

test("consent tokens, media URLs, MACs and AgentCore tags verify with both slots", async () => {
  for (const cfg of [current, next]) {
    const csrf = await mintCsrfToken(asEnv(cfg), binding), media = await signMediaUrlParams(cfg, "img", "tenant");
    const id = await mintAccessKeyId(asEnv(cfg), "tenant"), tag = await vaultMacHex(vaultKeys(cfg), "test", text);
    for (const accept of [dual, next, promoted]) {
      assert.ok(await verifyCsrfToken(asEnv(accept), csrf.token, csrf.nonce, binding));
      assert.ok((await verifyMediaUrlSignature(accept, "img", "tenant", String(media.exp), media.sig)).valid);
      assert.ok(await verifyVaultMacHex(vaultKeys(accept), "test", text, tag));
      assert.equal(await verifiedAccessKeyTenant(asEnv(accept), id), "tenant");
      assert.equal(await verifiedAccessKeyTenant(asEnv({ ...accept, AGENTCORE_KEY_ID_SECRET: independent }), id), "tenant");
    }
    const removed = cfg === current ? { VAULT_SECRET: B } : current;
    assert.equal(await verifyCsrfToken(asEnv(removed), csrf.token, csrf.nonce, binding), false);
    assert.equal((await verifyMediaUrlSignature(removed, "img", "tenant", String(media.exp), media.sig)).valid, false);
    assert.equal(await verifiedAccessKeyTenant(asEnv({ ...removed, AGENTCORE_KEY_ID_SECRET: independent }), id), null);
  }
  const stable = await mintAccessKeyId(asEnv({ ...current, AGENTCORE_KEY_ID_SECRET: independent }), "tenant");
  assert.equal(await verifiedAccessKeyTenant(asEnv({ VAULT_SECRET: B, AGENTCORE_KEY_ID_SECRET: independent }), stable), "tenant");
  assert.equal(await verifiedAccessKeyTenant(asEnv(next), stable), null);
});

test("resealing changes only values opened by a different key", async () => {
  const keys = vaultKeys(next);
  for (const bound of [false, true]) {
    const seal = (k: string) => bound ? sealSecretBound(text, k, "aad") : sealSecret(text, k);
    const rotate = (s: string, env: VaultEnv) => bound ? resealSecretBound(s, vaultKeys(env), "aad") : resealSecret(s, vaultKeys(env));
    const moved = await rotate(await seal(A), next);
    assert.ok(moved.changed && moved.keyId === fp(A));
    for (const s of [moved.value, await seal(B)]) for (const cfg of [next, promoted]) {
      const r = await rotate(s, cfg);
      assert.ok(!r.changed && r.value === s && r.keyId === fp(B));
    }
  }
  const old = await header(current);
  const config = { tools: [{ name: "hook", headers: { Auth: old } }] };
  assert.ok(await configNeedsHeaderRotation(next, "tenant", config));
  const moved = await resealToolHeader(next, "tenant", "Auth", old);
  assert.ok(moved.changed && moved.keyId === fp(A));
  assert.ok(!(await resealToolHeader(promoted, "tenant", "Auth", moved.value)).changed);
  assert.ok(!(await resealToolHeader(next, "tenant", "Auth", await header({ VAULT_SECRET: keys.next! }))).changed);
});
