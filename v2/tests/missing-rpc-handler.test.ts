import assert from "node:assert/strict";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { test } from "node:test";
import { isRetryableApiCode } from "../worker/src/lib/error-codes.ts";
import { toApiErrorResponse } from "../worker/src/lib/api-error-response.ts";
import type { Env } from "../worker/src/types.ts";

const hooks = workerHooks();
const { default: app } = await import("../worker/src/index.ts");
hooks.deregister();

test("global onError maps missing DO RPC methods to retryable 503 updating", async () => {
  let err: unknown;
  const env = {
    AGENT_DO: {
      idFromName: (n: string) => n,
      get: () => ({ evalListSets: async () => { throw err; } }),
    },
    TENANT_DO: {
      idFromName: (n: string) => n,
      get: () => ({
        verifyApiKey: async () => ({ tenantId: "tnt_test", keyId: "key_1", scopes: ["*"] }),
        getSettings: async () => { throw err; },
      }),
    },
  } as unknown as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const send = (path = "/v2/settings") => app.fetch(new Request("https://test" + path, { headers: { authorization: "Bearer cr_live_tnt_test.secret" } }), env, ctx);

  for (err of [
    new TypeError('The RPC receiver does not implement the method "getSettings".'),
    Object.assign(new Error("gone"), { status: 404, code: "method_not_found" }),
  ]) {
    const res = await send();
    assert.match(res.headers.get("Access-Control-Expose-Headers") ?? "", /Retry-After/i);
    await assertUpdating(res, "do_update_pending");
  }
  err = new TypeError('The RPC receiver does not implement the method "evalListSets".');
  await assertUpdating(await send("/v2/evals/sets"), "do_update_pending");
  for (const code of ["agent_update_pending", "do_update_pending", "camelfs_updating", "sandbox_update_pending",
    "tenant_binding_pending", "camelfs_binding_pending", "github_repos_unavailable", "diff_unavailable"]) {
    err = Object.assign(new Error("old"), { status: 503, code, retryAfterSeconds: 8 });
    await assertUpdating(toApiErrorResponse(err), code, 8);
  }
  err = new Error("storage failed");
  const internal = await send();
  assert.equal(internal.status, 500);
  assert.deepEqual(await internal.json(), { error: { code: "internal_error", message: "storage failed" } });
});

async function assertUpdating(res: Response, legacyCode: string, retryAfterSeconds = 5) {
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Retry-After"), String(retryAfterSeconds));
  assert.deepEqual(await res.json(), { error: {
    code: "updating", legacyCode, retryable: true, retryAfterSeconds,
    message: "camelRun is updating. Retry in a few seconds.",
  } });
}

test("only rollout errors give the console permission to retry", async () => {
  assert.ok(isRetryableApiCode("updating"));
  await assertUpdating(toApiErrorResponse({
    status: 503, code: "sandbox_policy_unconfirmed", message: "The workspace VM's object runs code from before native credentials",
  }), "sandbox_policy_unconfirmed");
  for (const code of ["account_email_unavailable", "sandbox_policy_unconfirmed", "team_change_pending"]) {
    const error = { code, message: "unavailable" };
    const res = toApiErrorResponse({ ...error, status: 503 });
    assert.equal(res.headers.get("Retry-After"), null);
    assert.deepEqual(await res.json(), { error });
  }
});
