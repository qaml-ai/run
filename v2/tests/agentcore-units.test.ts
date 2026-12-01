/**
 * AgentCore facade building blocks, without a Worker: which credential kinds may use which AgentCore surface (OAuth,
 * admin and agent credentials are refused), AAD-bound sealing of access-key records, and byte limits enforced while
 * streaming (cancel on overflow, bytes not UTF-16 units).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { openSecretBound, sealSecretBound } from "../worker/src/crypto.ts";
import { BodyTooLargeError, readBytesLimited } from "../worker/src/compat/agentcore/body.ts";
import { assertFacadeCaller, keyManagerRefusal } from "../worker/src/compat/agentcore/policy.ts";
import type { AuthContext } from "../worker/src/types.ts";

test("AgentCore policy: only tenant API keys reach the facade, key management and the importer", () => {
  const tenant = (scopes: string[]): AuthContext => ({ kind: "tenant", tenantId: "t1", keyId: "k1", scopes } as AuthContext);
  assert.doesNotThrow(() => assertFacadeCaller(tenant(["agentcore:*"]), true));
  assert.doesNotThrow(() => assertFacadeCaller(tenant(["agentcore:read"]), false));
  assert.throws(() => assertFacadeCaller(tenant(["agentcore:read"]), true), /agentcore:write/);
  assert.throws(() => assertFacadeCaller(tenant(["agent:*"]), false));
  const others: AuthContext[] = [
    { kind: "oauth", tenantId: "t1", keyId: "g1", scopes: ["*", "agentcore:*"] } as AuthContext,
    { kind: "admin", tenantId: "t1", scopes: ["*"] } as AuthContext,
    { kind: "agent", tenantId: "t1", agentId: "a1", scopes: ["agent:run"] } as AuthContext,
  ];
  for (const auth of others) {
    assert.throws(() => assertFacadeCaller(auth, false), /tenant API key/, auth.kind);
    assert.ok(keyManagerRefusal(auth, ["tokens:write", "admin"]), auth.kind);
    assert.ok(keyManagerRefusal(auth, ["agentcore:write"]), auth.kind);
  }
  assert.equal(keyManagerRefusal(tenant(["tokens:write"]), ["tokens:write", "admin"]), null);
  assert.ok(keyManagerRefusal(tenant(["agentcore:*"]), ["tokens:write", "admin"]));
});

test("Sealed access-key records open only with the identity they were sealed for (AES-GCM AAD)", async () => {
  const vault = "unit-test-vault-secret";
  const sealed = await sealSecretBound("{\"secret\":\"s\"}", vault, "tenant-a\u0000key-1");
  assert.match(sealed, /^b1\./);
  assert.equal(await openSecretBound(sealed, vault, "tenant-a\u0000key-1"), "{\"secret\":\"s\"}");
  await assert.rejects(openSecretBound(sealed, vault, "tenant-b\u0000key-1"));
  await assert.rejects(openSecretBound(sealed, vault, "tenant-a\u0000key-2"));
  await assert.rejects(openSecretBound(sealed, "other-vault", "tenant-a\u0000key-1"));
});

test("Body limits are enforced while streaming, in bytes, and the stream is cancelled on overflow", async () => {
  let pulls = 0;
  let cancelled = false;
  const chunk = new Uint8Array(16 * 1024);
  const endless = new ReadableStream<Uint8Array>({
    pull(c) { pulls++; c.enqueue(chunk); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readBytesLimited({ body: endless, headers: new Headers() }, 64 * 1024), BodyTooLargeError);
  assert.ok(cancelled, "the source is cancelled");
  assert.ok(pulls <= 7, `read ${pulls} chunks for a 64 KiB cap`);
  // A declared Content-Length over the cap is refused without reading.
  let read = false;
  const declared = new ReadableStream<Uint8Array>({ pull(c) { read = true; c.enqueue(chunk); c.close(); } });
  await assert.rejects(readBytesLimited({ body: declared, headers: new Headers({ "content-length": String(10 * 1024 * 1024) }) }, 1024), BodyTooLargeError);
  assert.equal(read, false);
  // Bytes, not UTF-16 units: 400 three-byte characters are 1200 bytes.
  const text = "€".repeat(400);
  assert.equal(text.length, 400);
  await assert.rejects(readBytesLimited(new Response(text), 1000), BodyTooLargeError);
  assert.equal((await readBytesLimited(new Response(text), 1200)).byteLength, 1200);
});
