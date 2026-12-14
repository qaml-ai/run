import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CamelRun,
  workflowMapScript,
  workflowScript,
  type FetchLike,
  type SwarmDetail,
  type SwarmItemRecord,
  type SwarmSummary,
} from "../src/index.ts";

describe("@camelai/run swarms & workflow helpers", () => {
  it("supports client.swarms create, get, getItem, list, cancel, and wait", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let getCount = 0;

    const fakeFetch: FetchLike = async (url, init) => {
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body: parsedBody });
      const u = new URL(url);

      if (method === "POST" && u.pathname === "/v2/swarms") {
        const res: SwarmSummary = {
          id: "swm_test1",
          status: "running",
          idempotencyKey: parsedBody?.idempotencyKey ?? null,
          target: parsedBody?.target ?? null,
          concurrency: parsedBody?.concurrency ?? 25,
          progress: { total: 2, pending: 2, running: 0, completed: 0, failed: 0, cancelled: 0, skipped: 0 },
          costUsd: 0,
          spendLimitUsd: parsedBody?.spendLimitUsd ?? null,
          itemSpendLimitUsd: parsedBody?.itemSpendLimitUsd ?? null,
          budgetExceeded: false,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, vmMs: 0, agentMs: 0 },
          metadata: null,
          createdAt: 1000,
          startedAt: 1000,
          endedAt: null,
          cancelledAt: null,
          error: null,
        };
        return new Response(JSON.stringify(res), { status: 202, headers: { "Content-Type": "application/json" } });
      }

      if (method === "GET" && u.pathname === "/v2/swarms/swm_test1") {
        getCount++;
        const settled = getCount >= 2;
        const includeItems = u.searchParams.get("includeItems") !== "false";
        const item0: SwarmItemRecord = {
          index: 0,
          status: "completed",
          metadata: { row: 0 },
          agentId: "agt_w0",
          agentKey: "swm_test1_i0",
          runId: "run_0",
          text: "ok-0",
          output: { answer: 0 },
          summary: "ok-0",
          usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001, vmMs: 0, agentMs: 50 },
          costUsd: 0.001,
          branch: "refs/heads/main",
          filesChanged: [],
          error: null,
          startedAt: 1000,
          endedAt: 1050,
        };
        const detail: SwarmDetail = {
          id: "swm_test1",
          status: settled ? "completed" : "running",
          idempotencyKey: "k1",
          target: { definition: "worker" },
          concurrency: 10,
          progress: {
            total: 2,
            pending: settled ? 0 : 1,
            running: settled ? 0 : 1,
            completed: settled ? 2 : 0,
            failed: 0,
            cancelled: 0,
            skipped: 0,
          },
          costUsd: settled ? 0.002 : 0,
          spendLimitUsd: 5,
          itemSpendLimitUsd: 1,
          budgetExceeded: false,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.002, vmMs: 0, agentMs: 100 },
          metadata: null,
          createdAt: 1000,
          startedAt: 1000,
          endedAt: settled ? 1100 : null,
          cancelledAt: null,
          error: null,
          items: includeItems ? [item0] : [],
          nextCursor: includeItems ? "1" : null,
        };
        return new Response(JSON.stringify(detail), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (method === "GET" && u.pathname === "/v2/swarms/swm_test1/items/1") {
        const item1: SwarmItemRecord = {
          index: 1,
          status: "completed",
          metadata: { row: 1 },
          agentId: "agt_w1",
          agentKey: "swm_test1_i1",
          runId: "run_1",
          text: "full output 1",
          collected: ["reports/a.txt"],
          output: { answer: 1 },
          summary: "full output 1",
          usage: null,
          costUsd: 0.001,
          branch: null,
          filesChanged: [],
          error: null,
          startedAt: 1000,
          endedAt: 1050,
        };
        return new Response(JSON.stringify(item1), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (method === "GET" && u.pathname === "/v2/swarms") {
        return new Response(
          JSON.stringify({
            swarms: [{ id: "swm_test1", idempotencyKey: "k1", status: "completed", totalItems: 2, completedItems: 2, failedItems: 0, costUsd: 0.002, createdAt: 1000, endedAt: 1100 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (method === "POST" && u.pathname === "/v2/swarms/swm_test1/cancel") {
        return new Response(
          JSON.stringify({ id: "swm_test1", status: "cancelled", progress: { total: 2, pending: 0, running: 0, completed: 1, failed: 0, cancelled: 1, skipped: 0 }, costUsd: 0.001 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const client = new CamelRun({ baseUrl: "https://api.test", apiKey: "cr_live_test", fetch: fakeFetch });

    const created = await client.swarms.create({
      target: { definition: "worker" },
      items: [{ prompt: "a", metadata: { row: 0 } }, { input: { n: 1 }, metadata: { row: 1 } }],
      collect: ["*.txt"],
      collectTo: "reports",
      concurrency: 10,
      spendLimitUsd: 5,
      itemSpendLimitUsd: 1,
      idempotencyKey: "k1",
    });
    assert.equal(created.id, "swm_test1");
    assert.equal(created.status, "running");

    const settled = await client.swarms.wait("swm_test1", { pollIntervalMs: 50, limit: 1 });
    assert.equal(settled.status, "completed");
    assert.equal(settled.items.length, 1);
    assert.equal(settled.nextCursor, "1");

    const item1 = await client.swarms.getItem("swm_test1", 1);
    assert.deepEqual(item1.collected, ["reports/a.txt"]);
    assert.equal(item1.index, 1);
    assert.equal(item1.text, "full output 1");

    const list = await client.swarms.list({ limit: 10, status: "completed" });
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, "swm_test1");

    const cancelled = await client.swarms.cancel("swm_test1");
    assert.equal(cancelled.status, "cancelled");

    assert.deepEqual((calls[0]!.body as { collect: string[] }).collect, ["*.txt"]);
    assert.equal((calls[0]!.body as { collectTo: string }).collectTo, "reports");
    await client.swarms.create({ target: { definition: "worker" }, items: ["a"], branch: "none" });
    assert.equal((calls.at(-1)!.body as { branch: string }).branch, "none");
    assert.equal(calls[0]!.method, "POST");
    assert.equal((calls[0]!.body as { concurrency: number }).concurrency, 10);
  });

  it("generates typed workflow scripts with workflowScript and workflowMapScript", () => {
    const script1 = workflowScript(async (wf) => {
      const results = await wf.map(["a", "b"], (item, _i, w) => w.run({ definition: "worker" }, item), { concurrency: 5 });
      return results;
    });
    assert.ok(script1.includes("wf.map"));
    assert.ok(script1.includes("w.run"));

    const script2 = workflowScript({ items: [1, 2, 3] }, async (wf, params) => {
      return wf.map(params.items, (n, _i, w) => w.run("existing", `item ${n}`), { concurrency: 2 });
    });
    assert.ok(script2.includes("const __params = {\"items\":[1,2,3]};"));

    const mapCode = workflowMapScript({
      target: { definition: "analyzer" },
      items: ["one", "two"],
      collect: ["*.txt"],
      collectTo: "reports",
      concurrency: 10,
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      spendLimitUsd: 0.25,
    });
    assert.ok(mapCode.includes('"collect":["*.txt"]'));
    assert.ok(mapCode.includes('"collectTo":"reports"'));
    const detached = workflowMapScript({ target: { definition: "worker" }, items: ["a"], branch: "none" });
    assert.ok(detached.includes('"branch":"none"'));
    assert.ok(mapCode.includes("wf.map(__items"));
    assert.ok(mapCode.includes("\"concurrency\":10"));
    assert.ok(mapCode.includes("\"spendLimitUsd\":0.25"));
  });
});
