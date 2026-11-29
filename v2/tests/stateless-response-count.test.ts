import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { Env } from "../worker/src/types.ts";

// Keep the real model loop and deterministic mock provider, replacing only
// the Durable Object transport so this test needs no Worker or network.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith("/tenant-do.ts") && context.parentURL?.includes("/worker/src/")) {
      return {
        url: `data:text/javascript,${encodeURIComponent(
          "export function getTenantStub(env) { return env.testTenant; } export function platformCreditReserve() { return null; }",
        )}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
const { executeStatelessRun } = await import("../worker/src/stateless-run.ts");
hooks.deregister();

test("stateless usage counts model responses, including tool steps but not individual tools", async () => {
  for (const fixture of [
    { input: "hello", responses: 1, tools: 0 },
    { input: "[CALL:first] [CALL:second] hello", responses: 3, tools: 2 },
    { input: "[PARALLEL_CALL:first] [PARALLEL_CALL:second] hello", responses: 2, tools: 2 },
  ]) {
    const settlements: Array<Record<string, unknown>> = [];
    const env = {
      testTenant: {
        async settleUsage(input: Record<string, unknown>) {
          settlements.push(input);
          return { settled: true };
        },
      },
    } as unknown as Env;
    const run = await executeStatelessRun(env, "fixture", {
      model: "mock/echo",
      input: fixture.input,
      tools: [{ name: "first" }, { name: "second" }],
    }, undefined, true);
    assert.equal(run.status, "completed");
    assert.equal(run.toolCalls.length, fixture.tools);
    assert.equal(settlements.length, 1, "one settlement for the whole run");
    assert.equal(settlements[0]!.responseCount, fixture.responses);
    assert.equal(settlements[0]!.refId, `srun:${run.id}`);
    assert.equal(settlements[0]!.inputTokens, run.usage.inputTokens);
    assert.equal(settlements[0]!.outputTokens, run.usage.outputTokens);
    assert.equal(settlements[0]!.costUsd, run.usage.costUsd);
  }
});
