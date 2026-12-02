import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function loadDirModules(dir: string) {
  const modules: Record<
    string,
    { type: "esm" | "wasm" | "data"; contents: string | Uint8Array<ArrayBuffer> }
  > = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      modules[entry] = { type: "wasm", contents: new Uint8Array(ab) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

test("import-history resolves appendFromAgentId before writing, and a retry appends the source exactly once (#1448)", async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-import-history-source-"));
  const workerOut = join(tmpDir, "worker");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const envVars = {
    ...process.env,
    XDG_CONFIG_HOME: "/tmp/xdg",
    WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs"),
  };

  execFileSync(
    "npx",
    ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut],
    { cwd: ROOT, env: envVars, stdio: "pipe" },
  );

  const adminSecret = "import-admin-secret";
  const vaultSecret = "import-vault-secret-32-bytes-minimum!!";

  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "camelrun-import-history-source",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: {
            mainModule: "index.js",
            modules: loadDirModules(workerOut),
          },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: adminSecret },
            VAULT_SECRET: { type: "text", value: vaultSecret },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
            TENANT_DO: { type: "durable-object", worker: "camelrun-import-history-source", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-import-history-source", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-import-history-source", exportName: "VoiceCallDO" },
          },
        },
      },
    ],
  });
  t.after(() => mf.dispose());

  const origin = "https://import-history-source.test";
  const fetcher: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return mf.dispatchFetch(url, init as never) as unknown as Promise<Response>;
  };

  const tenant = await CamelRun.createTenant({
    baseUrl: origin,
    fetch: fetcher,
    adminKey: adminSecret,
    name: "import-source-tenant",
    initialCreditsUsd: 5,
  });

  const headers = {
    authorization: `Bearer ${tenant.apiKey}`,
    "content-type": "application/json",
  };

  const put = async (key: string) => {
    const res = await fetcher(`${origin}/v2/agents/${key}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ model: "mock/default", instructions: "You are a helper." }),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { id: string }).id;
  };
  const importHistory = async (agentId: string, body: unknown) => {
    const res = await fetcher(`${origin}/v2/agents/${agentId}/import-history`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const history = async (agentId: string) => {
    const res = await fetcher(`${origin}/v2/agents/${agentId}/history?after=0&limit=50`, { headers });
    assert.equal(res.status, 200);
    return ((await res.json()) as { messages: Array<{ role: string; content: { text?: string } }> }).messages;
  };

  // The source: one live turn (user + assistant).
  const sourceId = await put("source-live");
  const run = await fetcher(`${origin}/v2/agents/${sourceId}/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "Summarize the conversation so far", wait: true }),
  });
  assert.equal(run.status, 200);
  assert.equal((await history(sourceId)).length, 2);

  const targetId = await put("restored");
  const supplied = [
    { seq: 1, runId: null, role: "user", content: { text: "Build me a reminder bot" }, tokensEst: 6, createdAt: 1_700_000_001_000 },
    { seq: 2, runId: null, role: "assistant", content: { text: "Done." }, tokensEst: 2, createdAt: 1_700_000_002_000 },
  ];

  // An unknown source is a 404 and the destination stays empty.
  const missing = await importHistory(targetId, { messages: supplied, append: false, appendFromAgentId: "no-such-agent" });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error?.code, "not_found");
  assert.equal((await history(targetId)).length, 0);

  // The retry with the right source imports both histories.
  const fixed = await importHistory(targetId, { messages: supplied, append: false, appendFromAgentId: "source-live" });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.json.alreadyImported, false);
  assert.equal(fixed.json.imported, 2);
  assert.equal(fixed.json.appendedFromSource, 2);
  assert.equal(fixed.json.sourceAppend, "appended");
  assert.equal(fixed.json.messageCount, 4);

  // Another retry changes nothing.
  const again = await importHistory(targetId, { messages: supplied, append: false, appendFromAgentId: "source-live" });
  assert.equal(again.status, 200);
  assert.equal(again.json.alreadyImported, true);
  assert.equal(again.json.imported, 0);
  assert.equal(again.json.appendedFromSource, 0);
  assert.equal(again.json.sourceAppend, "already_appended");
  assert.equal(again.json.messageCount, 4);

  const texts = (await history(targetId)).map((m) => [m.role, m.content.text]);
  assert.equal(texts.length, 4);
  assert.deepEqual(texts.slice(0, 2), [["user", "Build me a reminder bot"], ["assistant", "Done."]]);
  assert.deepEqual(texts[2], ["user", "Summarize the conversation so far"]);
  assert.equal(texts[3]![0], "assistant");

  // A source named on an agent that already had history, with no record of appending it, is reported, not guessed.
  const otherId = await put("restored-other");
  assert.equal((await importHistory(otherId, { messages: supplied, append: false })).status, 200);
  const late = await importHistory(otherId, { messages: supplied, append: false, appendFromAgentId: "source-live" });
  assert.equal(late.status, 200);
  assert.equal(late.json.alreadyImported, true);
  assert.equal(late.json.appendedFromSource, 0);
  assert.equal(late.json.sourceAppend, "skipped_existing_history");
  assert.equal((await history(otherId)).length, 2);
});
