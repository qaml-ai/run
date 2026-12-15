/**
 * A delegate whose child run fails is a failed tool call for the parent: the parent model gets the child's error code
 * and message, and the run's tool calls show `ok: false`. Before this, `delegate` and `wait_agent` returned the failed
 * child's record as an ordinary result, so the parent run reported every delegate ok and completed while its helpers
 * had failed (seen with #1511's $0 helpers). No silent fallbacks.
 */
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { childRunToolResult } from "../worker/src/pi/extensions.ts";

const ADMIN_SECRET = "delegate-child-failure-admin";

test("childRunToolResult: failed and cancelled children are tool errors with the child's code", () => {
  const ok = childRunToolResult({ id: "run_1", status: "completed", text: "done" }, { status: "completed" }, "helper");
  assert.equal(ok.isError, undefined);
  const waiting = childRunToolResult({ id: "run_1", status: "input_required" }, { status: "input_required" }, "helper");
  assert.equal(waiting.isError, undefined);
  const failed = childRunToolResult(
    { id: "run_2", status: "failed", error: { code: "spend_limit_exceeded", message: "Run spend limit exceeded ($0.000000 >= $0.000000)" } },
    { status: "failed" },
    "helper",
  );
  assert.equal(failed.isError, true);
  assert.equal(failed.diagnostics?.[0]?.code, "spend_limit_exceeded");
  const text = (failed.output?.[0] as { text: string }).text;
  assert.match(text, /Child agent 'helper' run run_2 failed: spend_limit_exceeded: Run spend limit exceeded/);
  const cancelled = childRunToolResult({ id: "run_3", status: "cancelled" }, {}, "helper");
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.diagnostics?.[0]?.code, "child_run_cancelled");
});

test("a delegate whose child fails is ok:false with the child's error, end to end", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegate-child-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "delegate-child-failure",
    main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "delegate-child-failure-vault-32-bytes!", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODELS: "1", CAMELFS_URL: "http://127.0.0.1:9" },
    ...agentBindings({ codemode: true, singleMigration: true }),
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  t.after(() => worker.dispose());
  const call = async (path: string, init: { method?: string; body?: unknown; key?: string } = {}) => {
    const res = await worker.fetch(`https://delegate.test${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: {
        ...(init.key ? { Authorization: `Bearer ${init.key}` } : { "X-Admin-Key": ADMIN_SECRET }),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text };
  };

  const tenant = await call("/v2/tenants", { body: { name: "delegate-child-failure", initialCreditsUsd: 5 } });
  assert.equal(tenant.status, 201, tenant.text);
  const key = tenant.json.apiKey as string;
  // Each helper gets at most the parent agent's $0.05; this one bills $0.08, so its own run fails on its limit while
  // the parent's run ($0.50) has plenty left and carries on.
  const parent = await call("/v2/agents/parent", { method: "PUT", key, body: { model: "mock/default", builtins: ["delegate"], spendLimitUsd: 0.05 } });
  assert.equal(parent.status, 201, parent.text);
  const childArgs = JSON.stringify({ prompt: "[COST:0.08] expensive helper work", key: "failing-helper" })
    .replaceAll("[", "\\u005b").replaceAll("]", "\\u005d");
  const run = await call("/v2/agents/parent/runs", { key, body: { prompt: `[CALL:delegate(${childArgs})] Delegate.`, spendLimitUsd: 0.5, wait: true } });
  assert.equal(run.status, 200, run.text);

  const child = await call("/v2/agents/failing-helper/runs", { key });
  assert.match(child.text, /"status":"failed"/, `the helper's run failed: ${child.text}`);
  assert.match(child.text, /spend_limit_exceeded/);

  const treePath = `/v2/agents/parent/runs/${run.json.id}?include=children`;
  assert.ok(parent.json.agentToken);
  assert.equal((await call(treePath, { key: parent.json.agentToken })).status, 403);
  const tree = (await call(treePath, { key })).json;
  assert.equal(tree.children.length, 1);
  assert.equal(tree.children[0].status, "failed");
  assert.equal(tree.children[0].runId, child.json.runs[0].id);
  assert.equal(tree.treeCostUsd, Number((run.json.usage.costUsd + child.json.runs[0].usage.costUsd).toFixed(8)));

  const delegateCall = (run.json.toolCalls ?? []).find((c: { name: string }) => c.name === "delegate");
  assert.ok(delegateCall, `the parent called delegate: ${run.text}`);
  assert.equal(delegateCall.ok, false, `a failed helper is a failed delegate call: ${JSON.stringify(delegateCall)}`);
  // The parent's history holds the tool result the model saw: the child's code and message.
  const history = await call("/v2/agents/parent/history?limit=50", { key });
  assert.equal(history.status, 200, history.text);
  assert.match(history.text, /Child agent 'failing-helper' run run_[0-9a-f]+ failed: spend_limit_exceeded/);
});
