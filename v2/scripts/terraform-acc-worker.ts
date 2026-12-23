/**
 * The camelRun Worker in local workerd for the Terraform provider's acceptance tests (terraform-provider-camelrun,
 * `TF_ACC=1 go test ./...`): the production Worker entry point with mock models, native camelFS lineages (no
 * container), the durable_object task engine (agent deletion) and a Telegram API stub, as the v2 E2E tests boot it.
 *
 *   node --experimental-strip-types scripts/terraform-acc-worker.ts <out.json>
 *
 * Writes `{ baseUrl, apiKey }` (a throwaway account of this local Worker) to <out.json> once it serves, then runs until
 * it is sent SIGTERM or SIGINT, or its stdin closes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const out = process.argv[2];
if (!out) {
  console.error("usage: terraform-acc-worker.ts <out.json>");
  process.exit(2);
}
const ADMIN = "terraform-acc-admin";

// Telegram's Bot API, enough for a channel to connect and disconnect: any well-formed token is a bot.
const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const telegram = createServer((req: IncomingMessage, res: ServerResponse) => {
  req.resume();
  req.on("end", () => {
    const m = /^\/tg\/bot([^/]+)\/(\w+)$/.exec(req.url ?? "");
    if (!m) return send(res, 404, { ok: false, description: "unknown stub path" });
    if (m[2] === "getMe") return send(res, 200, { ok: true, result: { id: 4242, is_bot: true, username: "camelrun_tf_bot", first_name: "Camel" } });
    return send(res, 200, { ok: true, result: true });
  });
});
await new Promise<void>((resolve) => telegram.listen(0, "127.0.0.1", resolve));
const tgPort = (telegram.address() as { port: number }).port;

const dir = mkdtempSync(join(tmpdir(), "camelrun-terraform-acc-"));
const config = join(dir, "wrangler.json");
writeFileSync(config, JSON.stringify({
  name: "camelrun-terraform-acc",
  main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
  compatibility_date: "2026-11-05",
  compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
  vars: {
    ADMIN_SECRET: ADMIN,
    VAULT_SECRET: "terraform-acc-vault-secret-32-bytes!!",
    DEFAULT_MODEL: "mock/echo",
    ALLOW_MOCK_MODELS: "1",
    CAMELFS_URL: "",
    // Validate and persist requested sizes without starting a VM.
    CAMELFS_VM_SIZES: "on",
    CAMELFS_VM_PREWARM: "off",
    DURABLE_TASK_ENGINE: "durable_object",
    CHANNEL_TELEGRAM_API_URL: `http://127.0.0.1:${tgPort}/tg`,
    CHANNEL_PUBLIC_URL: "https://run.example",
  },
  r2_buckets: [
    { binding: "MEDIA_BUCKET", bucket_name: "terraform-acc-media" },
    { binding: "CAMELFS_BUCKET", bucket_name: "terraform-acc-camelfs" },
  ],
  durable_objects: {
    bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" },
      { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "CHANNEL_DO", class_name: "ChannelDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
      { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
      { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
    ],
    code_update_strategy: { mode: "deferred", max_delay: 86400 },
  },
  migrations: [{
    tag: "v1",
    new_sqlite_classes: ["TenantDO", "SignupGuardDO", "AgentDO", "ChannelDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO", "DurableTaskDO"],
  }],
}));

const worker = await unstable_startWorker({
  config,
  dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
});
const baseUrl = (await worker.url).origin;
const res = await fetch(`${baseUrl}/v2/tenants`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-admin-key": ADMIN },
  body: JSON.stringify({ name: "terraform-acc", initialCreditsUsd: 5 }),
});
if (res.status !== 201) {
  console.error(`creating the test account failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
const { apiKey } = (await res.json()) as { apiKey: string };
writeFileSync(out, JSON.stringify({ baseUrl, apiKey }), { mode: 0o600 });
console.error(`terraform-acc-worker: serving ${baseUrl}`);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await worker.dispose().catch(() => {});
  telegram.closeAllConnections();
  telegram.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdin.on("end", stop);
process.stdin.resume();
