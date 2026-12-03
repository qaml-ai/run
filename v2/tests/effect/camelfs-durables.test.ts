import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, vi } from "vitest";
import { readySandboxEnvironment } from "../../worker/src/camelfs/environments.ts";
import { CamelfsLineageDO } from "../../worker/src/camelfs/lineage-do.ts";
import { registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";
import { DurableTaskDO, type DurableTaskInstanceRecord } from "../../worker/src/lib/durable-task-do.ts";
import {
  EGRESS_BODY_BUFFER_MAX,
  newEgressPlaceholder,
  normalizeEgressSecretsEffect,
  substituteEgressSecretsEffect,
  type EgressCredentialState,
} from "../../worker/src/lib/egress-secrets.ts";
import { fetchMcpWithRedirects } from "../../worker/src/lib/mcp-redirect.ts";
import type { Env } from "../../worker/src/types.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));

it.effect("buffers egress substitution through exactly 8 MiB and streams larger requests", () =>
  Effect.gen(function*() {
    const [binding] = (yield* normalizeEgressSecretsEffect([{
      name: "FIXTURE_TOKEN",
      placeholder: newEgressPlaceholder(),
      facade: "cma",
      credentialId: "vcrd_fixture",
    }]))!;
    const placeholder = binding!.placeholder;
    const parts = [`prefix ${placeholder.slice(0, 20)}`, `${placeholder.slice(20)} suffix`];
    const open = vi.fn(async () => "fixture-value");
    const credential: EgressCredentialState = {
      ok: true,
      networking: { type: "limited", allowed_hosts: ["api.example.test"] },
      injection: { header: true, body: true },
      open,
    };
    const encoder = new TextEncoder();

    expect(EGRESS_BODY_BUFFER_MAX).toBe(8 * 1024 * 1024);
    for (const length of [EGRESS_BODY_BUFFER_MAX, EGRESS_BODY_BUFFER_MAX + 1]) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(encoder.encode(part));
          controller.close();
        },
      });
      const request = new Request("https://api.example.test/submit", {
        method: "POST",
        headers: { "content-length": String(length), authorization: `Bearer ${placeholder}` },
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      const readWholeBody = vi.spyOn(request, "arrayBuffer");
      const outbound = yield* substituteEgressSecretsEffect(request, [binding!], async () =>
        new Map([[placeholder, credential]]));
      if (!(outbound instanceof Request)) throw new Error("Expected a substituted request");
      expect(readWholeBody).toHaveBeenCalledTimes(length === EGRESS_BODY_BUFFER_MAX ? 1 : 0);
      expect(outbound.headers.get("authorization")).toBe("Bearer fixture-value");
      expect(outbound.headers.has("content-length")).toBe(false);
      expect(yield* Effect.promise(() => outbound.text())).toBe("prefix fixture-value suffix");
    }
    expect(open).toHaveBeenCalledTimes(2);
  }));

it("rejects a snapshot whose environment holder predates the requested system packages", async () => {
  const environmentAwait = vi.fn(async ({ envKey }: { envKey: string }) => ({
    envKey,
    snapshotId: "snapshot-fixture",
    envProtocol: 1,
    state: "ready",
    updatedAt: 0,
  }));
  const env = {
    CAMELFS_CONTAINER_DO: { idFromName: (name: string) => name, get: () => ({ environmentAwait }) },
  } as unknown as Env;

  await expect(readySandboxEnvironment(env, "tnt_fixture", { packages: { system: ["libpq-dev"] } }, null, 0))
    .rejects.toMatchObject({ status: 503, code: "sandbox_policy_unconfirmed" });
  await expect(readySandboxEnvironment(env, "tnt_fixture", { packages: { npm: ["typescript"] } }, null, 0))
    .resolves.toMatchObject({ snapshotId: "snapshot-fixture" });
  expect(environmentAwait.mock.calls.every((args) => args[0].envKey.startsWith("env-"))).toBe(true);
});

it("returns the existing RPC error for a VM missing from an initialized lineage", async () => {
  const exec = vi.fn((query: string, ..._bindings: unknown[]) => ({
    rowsWritten: 0,
    toArray: () => query.includes("FROM lineage_meta WHERE id = 1")
      ? [{ lineage: "fixture", tenant_id: "tnt_fixture", default_ref: "refs/heads/main", created_at: 0 }]
      : [],
  }));
  const ctx = { storage: { sql: { exec }, kv: { get: () => 1 } } } as unknown as DurableObjectState;
  const lineage = new CamelfsLineageDO(ctx, {} as Env);

  await expect(lineage.getVm("missing")).rejects.toMatchObject({
    name: "ApiError", status: 404, code: "not_found", message: 'vm "missing" not found',
  });
  expect(exec).toHaveBeenCalledWith("SELECT * FROM vms WHERE vm_id = ?", "missing");
});

it("starts a durable task once and restarts its existing record without changing its params", async () => {
  const task = "camelfs-durables-fixture";
  registerDurableWorkflow(task, class { async run() {} });
  const records = new Map<string, unknown>();
  const setAlarm = vi.fn(async () => {});
  const storage = {
    sql: {},
    kv: { get: (key: string) => records.get(key), put: (key: string, value: unknown) => records.set(key, value) },
    transactionSync: <A>(fn: () => A) => fn(),
    setAlarm,
    sync: async () => {},
    list: async () => new Map(),
  };
  const ctx = { storage, blockConcurrencyWhile: (fn: () => Promise<void>) => fn() } as unknown as DurableObjectState;
  const instance = new DurableTaskDO(ctx, {});
  Object.defineProperty(instance, "ctx", { value: ctx });
  const starts = await Promise.all([
    instance.start(task, "fixture", { request: "first" }),
    instance.start(task, "fixture", { request: "second" }),
  ]);
  expect(starts).toEqual([{ created: true }, { created: false }]);
  expect(setAlarm).toHaveBeenCalledOnce();
  await instance.restart();
  expect(records.get("instance")).toMatchObject({
    task, id: "fixture", params: { request: "first" }, state: "queued", generation: 2,
  } satisfies Partial<DurableTaskInstanceRecord>);
  expect(setAlarm).toHaveBeenCalledTimes(2);
});

it("keeps only MCP protocol headers on a cross-origin redirect and leaves the response stream unread", async () => {
  const origin = "https://mcp.example.test";
  const target = "https://other.example.test/mcp";
  const cancel = vi.fn();
  const redirect = new Response(new ReadableStream({ cancel }), { status: 307, headers: { location: target } });
  const response = new Response("stream payload");
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(redirect).mockResolvedValueOnce(response);
  const onCredentialsDropped = vi.fn();

  const result = await fetchMcpWithRedirects(fetcher, `${origin}/mcp`, {
    method: "POST",
    body: "{}",
    headers: { "content-type": "application/json", authorization: "Bearer fixture-value" },
  }, { server: { url: `${origin}/mcp`, name: "fixture" }, env: {}, onCredentialsDropped });

  expect(cancel).toHaveBeenCalledOnce();
  expect(result).toBe(response);
  expect(result.bodyUsed).toBe(false);
  expect(fetcher).toHaveBeenNthCalledWith(2, target, expect.objectContaining({ method: "POST", body: "{}", redirect: "manual" }));
  const headers = new Headers(fetcher.mock.calls[1]?.[1]?.headers);
  expect(headers.get("content-type")).toBe("application/json");
  expect(headers.has("authorization")).toBe(false);
  expect(onCredentialsDropped).toHaveBeenCalledWith({
    server: "fixture", fromOrigin: origin, toOrigin: new URL(target).origin, headers: ["authorization"],
  });
});
