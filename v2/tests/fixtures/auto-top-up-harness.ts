import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { StripeFake, type Data } from "./stripe-fake.ts";

const origin = "https://auto-top-up.test";
const admin = "fixture-admin";
const signing = "whsec_auto_fixture";
const base = "/v2/billing/auto-top-up";
export type Account = Awaited<ReturnType<Awaited<ReturnType<typeof start>>["account"]>>;

export async function start(t: TestContext, enabled = true) {
  const fake = new StripeFake();
  const upstream = await fake.listen();
  t.after(() => { upstream.close(); fake.check(); });
  const dir = mkdtempSync(join(tmpdir(), "auto-top-up-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL("./auto-top-up-worker.ts", import.meta.url));
  writeFileSync(join(dir, "wrapper.ts"), `
export * from ${JSON.stringify(fixture)};
export { default } from ${JSON.stringify(fixture)};
const upstream = fetch;
globalThis.fetch = (input, options) => {
  const request = new Request(input, options);
  const url = new URL(request.url);
  return url.hostname === "api.stripe.com"
    ? upstream(new Request(${JSON.stringify(upstream.origin)} + url.pathname + url.search, request))
    : upstream(request);
};
`);
  const bindings = [["TENANT_DO", "TenantDO"], ["LEGACY", "LegacyTenantDO"], ["AGENT_DO", "AgentDO"], ["VOICE_CALL_DO", "VoiceCallDO"]];
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "auto-top-up-test", main: "wrapper.ts", compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: admin, VAULT_SECRET: "fixture-vault-secret-for-auto-top-up", STRIPE_MODE: "test", STRIPE_BILLING_URL: origin + "/console/billing",
      STRIPE_WEBHOOK_SECRET: signing, STRIPE_SECRET_KEY: "rk_test_fixture", ...(enabled ? { STRIPE_AUTO_TOP_UP: "on" } : {}) },
    durable_objects: { code_update_strategy: { mode: "deferred", max_delay: 86400 },
      bindings: bindings.map(([name, class_name]) => ({ name, class_name })) },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "fixture-media" }],
    migrations: [{ tag: "v1", new_sqlite_classes: bindings.map(([, name]) => name) }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  t.after(() => worker.dispose());

  const local = await worker.url;
  async function call(path: string, method = "GET", data?: Data, headers: Record<string, string> = {}, status = 200) {
    const r = await fetch(new URL(path, local), { method, headers: { "Content-Type": "application/json", ...headers },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const json = await r.json() as Data;
    assert.equal(r.status, status, `${method} ${path} (${json?.error?.code ?? ""} ${json?.error?.message ?? ""})`);
    fake.check();
    return json;
  }

  function webhook(type: string, object: Data, headers: Record<string, string> = {}, status = 200) {
    const event = { type, livemode: false, data: { object } };
    const now = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", signing).update(`${now}.${JSON.stringify(event)}`).digest("hex");
    return call("/v2/billing/stripe/webhook", "POST", event, { "stripe-signature": `t=${now},v1=${sig}`, ...headers }, status);
  }

  async function account(balance = 0) {
    const id = "tnt_" + randomUUID().replaceAll("-", "");
    const fixture = (op: string, data: Data = {}) => call(`/fixture/${id}/${op}`, "POST", data);
    const keys = await fixture("init", { balance });
    const hook = (op: string, data: Data = {}) => fixture(op, op === "settings" || op === "remove"
      ? { ...data, keyId: keys.keyIds[data.key ?? "enabling"] } : data);
    const headers = (key = "enabling") => ({ Authorization: `Bearer ${keys[key]}` });
    const settings = (patch: Data, key = "enabling", status = 200) => call(base, "PATCH", patch, headers(key), status);
    const state = () => call(base, "GET", undefined, headers());
    const turnOn = async (patch: Data = {}, status = 200) => settings({ revision: (await state()).revision, enabled: true, ...patch }, "enabling", status);
    const card = (method: string, key = "enabling", status = 200) => call(base + "/card", method, undefined, headers(key), status);
    const complete = (sessionId: string, key = "enabling", status = 200) =>
      call(base + "/card/complete", "POST", { sessionId }, headers(key), status);
    const save = async (last4 = "4242") => {
      const session = (await card("POST")).url.split("/").at(-1);
      fake.complete(session, last4);
      return complete(session);
    };
    // Ops reads the revision first; pass an older one to replay an earlier unlock.
    const unlock = async (attemptId?: string, extra: Record<string, string> = {}, status = 200, revision?: number) =>
      call("/v2/admin/ops/account/auto-top-up/unlock", "POST",
        { tenantId: id, reason: "reviewed", attemptId, revision: revision ?? (await fixture("snapshot")).revision },
        { "x-admin-key": admin, "x-ops-viewer": "test ops", ...extra }, status);
    return { id, headers, hook, settings, state, turnOn, card, complete, save, unlock, snapshot: () => hook("snapshot"),
      billing: () => call("/v2/billing", "GET", undefined, headers("api")),
      intents: () => [...fake.intents.values()].filter(pi => pi.metadata.tenant === id) };
  }

  function manual(tenant: string) {
    const pi = { id: "pi_" + randomUUID().replaceAll("-", ""), livemode: false, currency: "usd", status: "succeeded",
      amount: 2110, amount_received: 2110, metadata: { purpose: "agent-runtime-credit", credit: "20000000", order: randomUUID(), tenant } };
    fake.intents.set(pi.id, pi);
    return pi;
  }
  return { fake, account, call, webhook, manual, local, admin };
}
