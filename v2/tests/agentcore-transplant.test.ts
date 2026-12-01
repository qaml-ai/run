/**
 * Sealed AgentCore access-key records are bound to their record: a sealed value moved to another access key of the
 * same tenant does not open (AES-GCM additional data holds the tenant and access-key id), and a record in any other
 * format, including plain `sealSecret` output (the format before the binding, never shipped), is refused. The values
 * are moved by editing the stopped object's SQLite file.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sealSecret } from "../worker/src/crypto.ts";
import { AgentCoreWorld, createTenant, mintKey, signedFetch, VAULT_SECRET, type Harness } from "./helpers/agentcore-harness.ts";

const world = new AgentCoreWorld();
test.after(async () => { await world.dispose(); });

function db(): DatabaseSync {
  const files = world.doFiles("AgentCoreDO").filter((f) => f.endsWith(".sqlite") && !f.endsWith("metadata.sqlite"));
  assert.equal(files.length, 1, files.join(", "));
  return new DatabaseSync(join(world.persistDir, files[0]!));
}

const sealedOf = (id: string) => {
  const d = db();
  try { return String((d.prepare("SELECT sealed FROM ac_access_keys WHERE access_key_id = ?").get(id) as { sealed: string }).sealed); } finally { d.close(); }
};
const setSealed = (id: string, sealed: string) => {
  const d = db();
  try { d.prepare("UPDATE ac_access_keys SET sealed = ? WHERE access_key_id = ?").run(sealed, id); } finally { d.close(); }
};

test("a sealed access-key record moved to another key, or in the legacy format, does not authenticate", async () => {
  let h: Harness = await world.start();
  const a = await createTenant(h, "agentcore-transplant");
  const ka = await mintKey(h, a.apiKey);
  const kb = await mintKey(h, a.apiKey);
  const mem = await h.fetch("/agentcore/control/memories/create", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ name: "t_mem", eventExpiryDuration: 3 }) });
  const memoryId = ((await mem.json()) as { memory: { id: string } }).memory.id;
  const path = `/agentcore/memories/${memoryId}/actors`;
  const status = async (k: { accessKeyId: string; secretAccessKey: string }) => {
    const r = await signedFetch(h, path, { accessKeyId: k.accessKeyId, secret: k.secretAccessKey });
    return `${r.status} ${r.headers.get("x-amzn-errortype") ?? ""}`.trim();
  };
  assert.equal(await status(ka), "200");
  assert.equal(await status(kb), "200");
  await h.stop();

  const sa = sealedOf(ka.accessKeyId);
  const sb = sealedOf(kb.accessKeyId);
  assert.match(sa, /^b1\./);
  // Swap the two records' sealed values: each key now holds the other's (valid, same-tenant) ciphertext.
  setSealed(ka.accessKeyId, sb);
  setSealed(kb.accessKeyId, sa);
  h = await world.start();
  for (const k of [ka, kb]) {
    assert.equal(await status(k), "403 UnrecognizedClientException", "B's sealed record does not open as A's");
    // Signing with the other key's secret does not help either: the record never opens.
    const other = k === ka ? kb : ka;
    assert.equal(await status({ accessKeyId: k.accessKeyId, secretAccessKey: other.secretAccessKey }), "403 UnrecognizedClientException");
  }
  await h.stop();

  // A legacy (unbound) record wrapping this tenant's own, valid API key and A's secret: refused.
  setSealed(ka.accessKeyId, await sealSecret(JSON.stringify({ secret: ka.secretAccessKey, apiKey: a.apiKey }), VAULT_SECRET));
  setSealed(kb.accessKeyId, sb);
  h = await world.start();
  assert.equal(await status(ka), "403 UnrecognizedClientException", "only b1. records open");
  assert.equal(await status(kb), "200", "the restored record works again, so the edits are what failed A");
  await h.stop();

  setSealed(ka.accessKeyId, sa);
  h = await world.start();
  assert.equal(await status(ka), "200");
  await h.stop();
});
