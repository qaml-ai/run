/**
 * The provider request body pi-ai builds for every model and billing mode production ran in the 7 days to 2026-12-02
 * (Analytics Engine, camelrun_runs_prod, blob6 model and blob10 billing; mock/ and tenant-defined providers left
 * out), compared with the bodies recorded on main before the retired-model change (fixtures/in-use-request-bodies.json).
 * A change to how models are called must leave these unchanged, or update the fixture on purpose.
 *
 * The same for a compaction's bounded summary request (fixtures/in-use-compaction-request-bodies.json, recorded on main
 * before #1440). A platform-funded run rebuilt for its resume (#1441) must send the same platform bodies.
 *
 * Re-record (on the commit whose bodies are the reference): RECORD_REQUEST_BODIES=1 node --test tests/in-use-request-bodies.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { summarizeBounded } from "../worker/src/pi/bounded-compaction.ts";
import { BYOK, PLATFORM, bodyFor, modelsFor } from "./helpers/request-bodies.ts";

const FIXTURE = new URL("./fixtures/in-use-request-bodies.json", import.meta.url);
const COMPACTION_FIXTURE = new URL("./fixtures/in-use-compaction-request-bodies.json", import.meta.url);

/** The body of a compaction's first bounded summary request for `id`: a short thread, the agent's level. */
async function compactionBodyFor(id: string, byok: boolean): Promise<unknown> {
  const { models, model, level } = await modelsFor(id, byok);
  let body: unknown;
  const messages: Message[] = [
    { role: "user", content: "Summarize the order ORDER-7731.", timestamp: 1 },
    { role: "toolResult", toolCallId: "c1", toolName: "lookup", content: [{ type: "text", text: "ORDER-7731 shipped" }], isError: false, timestamp: 2 },
  ];
  await summarizeBounded({
    models: {
      completeSimple: (m, context, options) => {
        const ctl = new AbortController();
        return models.completeSimple(m, context, {
          ...options,
          signal: ctl.signal,
          onPayload: (payload: unknown) => {
            body ??= payload;
            ctl.abort();
            return undefined;
          },
          fetch: (async () => new Response("{}", { status: 400 })) as typeof fetch,
        });
      },
    },
    model,
    messages,
    reasoning: level ?? "off",
    sessionId: "session-fixture",
    now: () => 1,
    sleep: async () => {},
  }).catch(() => undefined);
  return body ?? { error: "no request" };
}

test("the request body of every model production used last week is unchanged", async () => {
  const bodies: Record<string, unknown> = {};
  for (const [ids, byok] of [[PLATFORM, false], [BYOK, true]] as const) {
    for (const id of ids) bodies[`${byok ? "byok" : "platform"} ${id}`] = await bodyFor(id, byok);
  }
  if (process.env.RECORD_REQUEST_BODIES === "1") {
    writeFileSync(FIXTURE, `${JSON.stringify(bodies, null, 1)}\n`);
    return;
  }
  const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  // As sent: JSON drops undefined fields, as the recording did.
  const sent = JSON.parse(JSON.stringify(bodies)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(bodies).sort(), Object.keys(recorded).sort());
  for (const key of Object.keys(recorded)) {
    assert.ok(!(recorded[key] as { error?: unknown }).error, `${key}: the reference has no body (${JSON.stringify(recorded[key])})`);
    assert.deepEqual(sent[key], recorded[key], key);
  }
});

test("the bounded compaction request of every model production used last week is unchanged", async () => {
  const bodies: Record<string, unknown> = {};
  for (const [ids, byok] of [[PLATFORM, false], [BYOK, true]] as const) {
    for (const id of ids) bodies[`${byok ? "byok" : "platform"} ${id}`] = await compactionBodyFor(id, byok);
  }
  if (process.env.RECORD_REQUEST_BODIES === "1") {
    writeFileSync(COMPACTION_FIXTURE, `${JSON.stringify(bodies, null, 1)}\n`);
    return;
  }
  const recorded = JSON.parse(readFileSync(COMPACTION_FIXTURE, "utf8")) as Record<string, unknown>;
  const sent = JSON.parse(JSON.stringify(bodies)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(bodies).sort(), Object.keys(recorded).sort());
  for (const key of Object.keys(recorded)) {
    assert.ok(!(recorded[key] as { error?: unknown }).error, `${key}: the reference has no body (${JSON.stringify(recorded[key])})`);
    assert.deepEqual(sent[key], recorded[key], key);
  }
});

test("a platform-funded run rebuilt for its resume sends the body it started with, for every model (#1441)", async () => {
  // refreshModels for a resumed platform run: no prefetched key, and every provider lookup (aliases too) answers none.
  const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  for (const id of PLATFORM) {
    const body = await bodyFor(id, false, { pinned: true });
    assert.deepEqual(JSON.parse(JSON.stringify(body)), recorded[`platform ${id}`], id);
  }
});
