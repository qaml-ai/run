/**
 * A self-hosted deployment's grant issuer (`WAG_ISSUER_MODE=deployment`, wag-issuer.ts) on a running Worker: the one
 * issuer, no tenant issuers, and `503 wag_unavailable` (never metadata without keys) while the signing key is missing.
 * Its own file: one Worker per test process.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-wag-deployment";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("wag issuer in deployment mode", () => {
  it("deployment mode: one issuer; a missing signing key is 503 wag_unavailable, never metadata without keys", async () => {
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;
    const tempDir = mkdtempSync(join(tmpdir(), "camelrun-wag-deployment-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-wag-issuer-deployment-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", WAG_ISSUER_BASE_URL: `${url}/v2`, WAG_ISSUER_MODE: "deployment" },
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] }],
    }));
    const second = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" } });
    try {
      for (let i = 0; i < 150 && !(await fetch(`${url}/healthz`).catch(() => null))?.ok; i++) await new Promise((r) => setTimeout(r, 100));
      for (const p of ["/v2/issuers/deployment/.well-known/openid-configuration", "/.well-known/openid-configuration/v2/issuers/deployment", "/v2/issuers/deployment/jwks.json"]) {
        const res = await fetch(`${url}${p}`);
        assert.equal(res.status, 503, p);
        assert.equal(((await res.json()) as { error?: { code?: string } }).error?.code, "wag_unavailable", p);
      }
      const tenantPath = await fetch(`${url}/v2/issuers/iss_0123456789abcdefghijklmnop/.well-known/openid-configuration`);
      assert.equal(tenantPath.status, 404, "a tenant issuer does not exist in deployment mode");
      await tenantPath.body?.cancel();
      // A wag credential there names the deployment's issuer.
      const key = (await CamelRun.createTenant({ baseUrl: url, adminKey: ADMIN_SECRET, name: "wag-dep", initialCreditsUsd: 1 })).apiKey;
      const h = { "x-api-key": key, "content-type": "application/json" };
      const vault = await (await fetch(`${url}/anthropic/v1/vaults`, { method: "POST", headers: h, body: JSON.stringify({ display_name: "v" }) })).json() as { id: string };
      const cred = await (await fetch(`${url}/anthropic/v1/vaults/${vault.id}/credentials`, { method: "POST", headers: h, body: JSON.stringify({ auth: { type: "wag", mcp_server_url: "https://mcp.example.com/mcp" } }) })).json() as { auth: { issuer: string } };
      assert.equal(cred.auth.issuer, `${url}/v2/issuers/deployment`);
    } finally {
      await second.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

});
