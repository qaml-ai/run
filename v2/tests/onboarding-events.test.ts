import assert from "node:assert/strict";
import test from "node:test";
import { workerHooks } from "./helpers/worker-hooks.ts";
import type { Env } from "../worker/src/types.ts";

const hooks = workerHooks();
const { default: app } = await import("../worker/src/index.ts");
hooks.deregister();

const visit = "k3j9x0aa71c2f4d8";
const view = { flow: "get_started_v1", type: "view", target: "get_started", option: "home", progress: 1, ms: 0 };
const tenantId = "tnt_test";

function fixture(getProfile: () => { createdAt: number } | null | Promise<never> = () => ({ createdAt: Date.now() - 1000 })) {
  const points: Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0][] = [];
  let reads = 0;
  const env = {
    ANALYTICS: { writeDataPoint: point => points.push(point) } satisfies AnalyticsEngineDataset,
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        verifyApiKey: () => ({ tenantId, accountId: "acct_test", scopes: ["tenant:read"] }),
        verifyAgentToken: () => ({ tenantId, agentId: "agt_test" }),
        verifyRepoToken: () => ({ tenantId, repoId: "repo_test", mode: "read" }),
        checkOAuthAccess: () => true,
        getProfile: () => { reads++; return getProfile(); },
      }),
    },
    MEDIA_BUCKET: {
      get: (key: string) => ({
        etag: "test",
        json: () => key.startsWith("oauth/tokens/")
          ? { tenantId, grantId: "grant", kind: "access", expiresAt: Date.now() + 60_000 }
          : { tenantId, grantId: "grant", scope: "tenant:read", usedAt: Date.now() },
      }),
    },
  } as unknown as Env;
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const post = (body: unknown, token = "cr_live_tnt_test.fake") =>
    app.fetch(new Request("https://test/v2/onboarding/events", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }), env, ctx);
  return { post, points, reads: () => reads };
}

test("POST /v2/onboarding/events accepts tenant:read, reads the profile once and ignores extra fields", async () => {
  const { post, points, reads } = fixture();
  const response = await post({ visit, tenantId: "fake", accountId: "fake", events: [
    view, { flow: "get_started_v2", type: "choice", target: "where_ai", option: "claude_code", text: "private" },
  ] });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { recorded: 2 });
  assert.equal(reads(), 1);
  assert.equal(points.length, 2);
  assert.deepEqual(points[0]!.blobs, ["onboarding_event", tenantId, "acct_test", visit, "view", "get_started", "home", "", view.flow, ""]);
  assert.deepEqual(points[1]!.blobs, ["onboarding_event", tenantId, "acct_test", visit, "choice", "where_ai", "claude_code", "", "get_started_v2", ""]);
  assert.ok(points[0]!.doubles![0] >= 1000);
  assert.equal(points[0]!.doubles![0], points[1]!.doubles![0]);
});

test("bad onboarding fields reject the entire batch without writing or reflecting input", async () => {
  const { post, points, reads } = fixture();
  const bad = async (body: unknown, field: string) => {
    const response = await post(body);
    assert.equal(response.status, 400, field);
    const { error } = await response.json() as { error: { code: string; message: string } };
    assert.equal(error.code, "invalid_request");
    assert.ok(error.message.includes(field), error.message);
    assert.doesNotMatch(error.message, /example.com/);
  };
  for (const id of [null, 12345678, "short", "a".repeat(33), "bad_visit", "CapitalX"]) {
    await bad({ visit: id, events: [view] }, "visit");
  }
  for (const events of [null, {}, [], [null], Array(21).fill(view)]) await bad({ visit, events }, "events");
  await bad({ visit, events: [view, { ...view, type: "text", value: 4 }] }, "events[1].option");
  for (const [field, values] of Object.entries({
    flow: ["1start", "get started", "a".repeat(33), null],
    type: ["click", "VIEW", ["view"]],
    target: ["bad id", "Mixed", "_id", "a".repeat(49), 123],
    option: ["user@example.com", "", null, "_test", "a".repeat(49)],
    progress: [-2, 101, 1.5, "2", null],
    value: [null, "2", true],
    ms: [null, "0", false],
  })) {
    for (const value of values) await bad({ visit, events: [view, { ...view, [field]: value }] }, field);
  }
  for (const field of ["value", "ms"]) {
    await bad(JSON.stringify({ visit, events: [{ ...view, [field]: 12345 }] }).replace("12345", "1e999"), field);
  }
  assert.equal(reads(), 0);
  assert.deepEqual(points, []);
});

test("onboarding accepts 16 KiB and rejects a larger body before reading the profile or writing events", async () => {
  const { post, points, reads } = fixture();
  const body = JSON.stringify({ visit, events: [view] }).padEnd(16 * 1024);
  const response = await post(body + " ");
  assert.equal(response.status, 413);
  const { error } = await response.json() as { error: { code: string; message: string } };
  assert.equal(error.code, "payload_too_large");
  assert.match(error.message, /16384 bytes/);
  assert.equal(reads(), 0);
  assert.deepEqual(points, []);
  assert.equal((await post(body)).status, 202);
});

test("agent, repository and OAuth credentials cannot report onboarding", async () => {
  const { post, points, reads } = fixture();
  for (const token of ["agt_tok_tnt_test.agt_test.fake", "cr_repo_tnt_test.id_fake", "aro_fake"]) {
    const response = await post({ visit, events: [view] }, token);
    assert.equal(response.status, 403);
  }
  assert.equal(reads(), 0);
  assert.deepEqual(points, []);
});

test("a failed or missing profile still records all 20 events with an unknown age", async () => {
  for (const profile of [() => null, () => { throw new Error("unavailable"); }]) {
    const { post, points, reads } = fixture(profile);
    const response = await post({ visit, events: Array(20).fill(view) });
    assert.equal(response.status, 202);
    assert.equal(reads(), 1);
    assert.equal(points.length, 20);
    assert.ok(points.every(point => point!.doubles![0] === -1));
  }
});

test("a stalled profile cannot hold the batch past the two-second deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const { post, points } = fixture(() => {
    started.resolve();
    return new Promise<never>(() => {});
  });
  const response = post({ visit, events: [view] });
  await started.promise;
  t.mock.timers.tick(2000);
  assert.equal((await response).status, 202);
  assert.equal(points[0]!.doubles![0], -1);
});
