import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Env } from "../worker/src/types.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject {} export class WorkerEntrypoint {} export class RpcTarget {}" };
    }
    return nextResolve(specifier, context);
  },
});
const { default: app } = await import("../worker/src/index.ts");
hooks.deregister();

test("global onError maps missing DO RPC methods to 503 do_update_pending", async () => {
  let err: unknown;
  const env = {
    TENANT_DO: {
      idFromName: (n: string) => n,
      get: () => ({
        verifyApiKey: async () => ({ tenantId: "tnt_test", keyId: "key_1", scopes: ["*"] }),
        getSettings: async () => { throw err; },
      }),
    },
  } as unknown as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const send = () => app.fetch(new Request("https://test/v2/settings", { headers: { authorization: "Bearer cr_live_tnt_test.secret" } }), env, ctx);

  for (err of [
    new TypeError('The RPC receiver does not implement the method "getSettings".'),
    Object.assign(new Error("gone"), { status: 404, code: "method_not_found" }),
  ]) {
    const res = await send();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: { code: "do_update_pending", message: "Service is completing an upgrade; retry shortly." } });
  }
  err = new Error("storage failed");
  const internal = await send();
  assert.equal(internal.status, 500);
  assert.deepEqual(await internal.json(), { error: { code: "internal_error", message: "storage failed" } });
});
