/**
 * Claude Managed Agents outcomes (`user.define_outcome`) with the official SDK: the agent works, a separate grader
 * request to the session's model evaluates each answer against the rubric, and the agent revises until satisfied,
 * failed or out of iterations. The model is a fake Anthropic API reached through the tenant's own Anthropic key, so
 * every provider request body (the agent's and the grader's) is asserted as sent.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { OUTCOME_GRADER_SYSTEM_PROMPT, outcomeGraderPrompt, revisionMessage, finalTurnMessage } from "../worker/src/pi/outcome-grader.ts";
import { outcomePrompt } from "../worker/src/compat/anthropic/outcomes.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-outcomes";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const MODEL = "claude-haiku-5-5";
const RUBRIC = "# Haiku rubric\n- Exactly three lines\n- Mentions the sea";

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

type StreamEvent = { type: string; id?: string; stop_reason?: { type: string; event_ids?: string[] }; [k: string]: unknown };

async function readUntilIdle(stream: AsyncIterable<StreamEvent> & { controller: AbortController }, timeoutMs = 30_000): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  const timer = setTimeout(() => stream.controller.abort(), timeoutMs);
  try {
    for await (const ev of stream) {
      events.push(ev);
      if (ev.type === "session.status_idle" && ev.stop_reason?.type !== "requires_action") break;
    }
  } finally {
    clearTimeout(timer);
  }
  assert.equal(events.at(-1)?.type, "session.status_idle", `stream ended without idle: ${JSON.stringify(events.map((e) => e.type))}`);
  return events;
}

type ProviderBody = { model: string; system?: unknown; messages: Array<{ role: string; content: unknown }>; max_tokens: number; tools?: unknown; thinking?: unknown; [k: string]: unknown };

/** The text of a request's system prompt or of one message's content, whatever block shape pi-ai sends. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? (b as { text: string }).text : "")).join("");
  return "";
}

/** The texts of a request's user turns, in order. */
const userTexts = (body: ProviderBody) => body.messages.filter((m) => m.role === "user").map((m) => textOf(m.content));

const isGrader = (body: ProviderBody) => textOf(body.system).startsWith("You are a grader.");

describe("Managed Agents outcomes: define_outcome, a separate grader, revisions", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fakeAnthropic: Server;
  let fakeAnthropicUrl: string;
  let client: Anthropic;
  let tenantKey: string;
  let agentId: string;
  let envId: string;
  const agentBodies: ProviderBody[] = [];
  const graderBodies: ProviderBody[] = [];
  /** What the grader answers next (raw text); empty: a fixed satisfied verdict. */
  const verdicts: string[] = [];
  let drafts = 0;

  const sse = (text: string, input = 11, output = 7) => {
    const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    return (
      ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: MODEL, stop_reason: null, usage: { input_tokens: input, output_tokens: 0 } } }) +
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
      ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } }) +
      ev("message_stop", { type: "message_stop" })
    );
  };

  const v2 = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${workerUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${tenantKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path} → ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };

  before(async () => {
    fakeAnthropic = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ProviderBody;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (isGrader(body)) {
          graderBodies.push(body);
          res.end(sse(verdicts.shift() ?? JSON.stringify({ result: "satisfied", explanation: "All criteria met." }), 300, 40));
          return;
        }
        agentBodies.push(body);
        const reply = () => res.end(sse(`draft ${++drafts}`));
        if (JSON.stringify(body.messages).includes("SLOW")) setTimeout(reply, 4_000);
        else reply();
      });
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    fakeAnthropicUrl = `http://127.0.0.1:${(fakeAnthropic.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-outcomes-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-outcomes-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
        r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" } });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-outcomes", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    await v2("PUT", "/v2/providers/anthropic", { apiKey: "sk-ant-outcomes-test", baseUrl: fakeAnthropicUrl });
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    envId = (await client.beta.environments.create({ name: "outcomes", config: { type: "cloud" } })).id;
    agentId = (await client.beta.agents.create({ name: "poet", model: MODEL, system: "You write haiku." })).id;
  });

  after(async () => {
    await worker?.dispose();
    fakeAnthropic?.closeAllConnections();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const listAll = async (sessionId: string) => {
    const out: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(sessionId)) out.push(ev as StreamEvent);
    return out;
  };
  const persisted = (events: StreamEvent[]) => events.filter((e) => e.type !== "ping" && e.type !== "event_start" && e.type !== "event_delta");

  it("revises on needs_revision and stops when satisfied; the grader is a separate request to the session's model, its body asserted", async () => {
    agentBodies.length = 0;
    graderBodies.length = 0;
    verdicts.push(JSON.stringify({ result: "needs_revision", explanation: "Line count is 2; the rubric needs exactly three lines." }));
    verdicts.push(JSON.stringify({ result: "satisfied", explanation: "Three lines, and the sea is there." }));
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    const sent = await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.define_outcome", description: "Write a haiku about the sea", rubric: { type: "text", content: RUBRIC }, max_iterations: 3 }],
    });
    const echo = sent.data![0]! as unknown as StreamEvent;
    assert.match(String(echo.outcome_id), /^outc_01[0-9A-Za-z]{22}$/);
    assert.deepEqual(echo, {
      id: echo.id,
      description: "Write a haiku about the sea",
      max_iterations: 3,
      outcome_id: echo.outcome_id,
      processed_at: echo.processed_at,
      rubric: { type: "text", content: RUBRIC },
      type: "user.define_outcome",
    });
    const events = persisted(await readUntilIdle(stream as never));
    assert.deepEqual(events.map((e) => e.type), [
      "session.status_running", "session.thread_status_running", "user.define_outcome",
      "span.model_request_start", "agent.message", "span.model_request_end",
      "span.outcome_evaluation_start", "span.outcome_evaluation_end",
      "span.model_request_start", "agent.message", "span.model_request_end",
      "span.outcome_evaluation_start", "span.outcome_evaluation_end",
      "session.thread_status_idle", "session.usage", "session.status_idle",
    ]);
    const define = events[2]!;
    assert.deepEqual(define, { ...echo, processed_at: define.processed_at });
    const [start0, end0, , , , start1, end1] = events.slice(6);
    const outcomeId = echo.outcome_id;
    assert.deepEqual(start0, { id: start0!.id, iteration: 0, outcome_id: outcomeId, processed_at: start0!.processed_at, type: "span.outcome_evaluation_start" });
    const graderUsage = { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_tokens: 300, output_tokens: 40 };
    assert.deepEqual(end0, {
      id: end0!.id,
      explanation: "Line count is 2; the rubric needs exactly three lines.",
      iteration: 0,
      outcome_evaluation_start_id: start0!.id,
      outcome_id: outcomeId,
      processed_at: end0!.processed_at,
      result: "needs_revision",
      type: "span.outcome_evaluation_end",
      usage: graderUsage,
    });
    assert.equal(start1!.iteration, 1);
    assert.deepEqual(end1, {
      id: end1!.id,
      explanation: "Three lines, and the sea is there.",
      iteration: 1,
      outcome_evaluation_start_id: start1!.id,
      outcome_id: outcomeId,
      processed_at: end1!.processed_at,
      result: "satisfied",
      type: "span.outcome_evaluation_end",
      usage: graderUsage,
    });
    // The grader's feedback reached the agent as its next input, and is not a user.message in the events.
    assert.equal(agentBodies.length, 2);
    assert.ok(userTexts(agentBodies[0]!).some((t) => t.includes(outcomePrompt("Write a haiku about the sea", RUBRIC))), "the prompt is the description and the rubric");
    const revision = revisionMessage(1, 3, "Line count is 2; the rubric needs exactly three lines.");
    assert.ok(userTexts(agentBodies[1]!).some((t) => t.includes(revision)), "the revision request carries the grader's feedback");
    assert.ok(!userTexts(agentBodies[0]!).some((t) => t.includes(revision)));

    // The grader requests, exactly: the session's model, the grader system prompt, one user message with the task, the
    // rubric, the work log and the answer; no tools, no thinking, no agent conversation.
    assert.equal(graderBodies.length, 2);
    console.log("grader request body:", JSON.stringify(graderBodies[0]));
    // The work log is the work before the answer graded (the answer itself is in <final_answer>): nothing before the
    // first answer, the first answer before the second.
    for (const [i, body] of graderBodies.entries()) {
      const work = i === 0 ? "" : "Agent:\ndraft 1";
      assert.deepEqual(body, {
        model: MODEL,
        messages: [{ role: "user", content: [{ type: "text", text: outcomeGraderPrompt({ description: "Write a haiku about the sea", rubric: RUBRIC }, i, work, `draft ${i + 1}`) }] }],
        max_tokens: 4096,
        stream: true,
        system: [{ type: "text", text: OUTCOME_GRADER_SYSTEM_PROMPT }],
        thinking: { type: "disabled" },
      });
    }

    // The session's outcome_evaluations, and the event list equal to the stream.
    const read = await client.beta.sessions.retrieve(session.id);
    assert.deepEqual(read.outcome_evaluations, [{
      completed_at: read.outcome_evaluations[0]!.completed_at,
      description: "Write a haiku about the sea",
      explanation: "Three lines, and the sea is there.",
      iteration: 1,
      outcome_id: outcomeId as string,
      result: "satisfied",
      type: "outcome_evaluation",
    }]);
    assert.ok(read.outcome_evaluations[0]!.completed_at);
    const listed = await listAll(session.id);
    assert.deepEqual(listed.map((e) => `${e.type} ${e.id}`), events.map((e) => `${e.type} ${e.id}`));
    assert.deepEqual(listed.filter((e) => e.type.startsWith("span.outcome")), events.filter((e) => e.type.startsWith("span.outcome")));
    // The grader's usage is the run's: the session's usage counts both grader requests.
    const usage = (events.find((e) => e.type === "session.usage") as unknown as { usage: { input_tokens: number; output_tokens: number } }).usage;
    assert.equal(usage.output_tokens, 7 + 7 + 40 + 40);
  });

  it("max_iterations_reached gets one ungraded wrap-up turn; failed ends at once; a file rubric is read", async () => {
    graderBodies.length = 0;
    agentBodies.length = 0;
    verdicts.push(JSON.stringify({ result: "needs_revision", explanation: "Not about the sea." }));
    const s1 = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    let stream = await client.beta.sessions.events.stream(s1.id);
    await client.beta.sessions.events.send(s1.id, { events: [{ type: "user.define_outcome", description: "One haiku", rubric: { type: "text", content: RUBRIC }, max_iterations: 1 }] });
    let events = persisted(await readUntilIdle(stream as never));
    assert.deepEqual(events.map((e) => e.type).slice(3), [
      "span.model_request_start", "agent.message", "span.model_request_end",
      "span.outcome_evaluation_start", "span.outcome_evaluation_end",
      "span.model_request_start", "agent.message", "span.model_request_end",
      "session.thread_status_idle", "session.usage", "session.status_idle",
    ]);
    assert.equal(events.find((e) => e.type === "span.outcome_evaluation_end")!.result, "max_iterations_reached");
    assert.equal(graderBodies.length, 1, "the wrap-up answer is not graded");
    assert.ok(userTexts(agentBodies[1]!).some((t) => t.includes(finalTurnMessage(1, 1, "Not about the sea."))));
    assert.equal((await client.beta.sessions.retrieve(s1.id)).outcome_evaluations[0]!.result, "max_iterations_reached");

    // failed: the rubric cannot apply; no revision. The file rubric's text is what the grader gets.
    const rubricFile = await client.beta.files.upload({ file: await toFile(Buffer.from(RUBRIC), "rubric.md", { type: "text/markdown" }) });
    verdicts.push(JSON.stringify({ result: "failed", explanation: "The task asks for prose; the rubric grades a haiku." }));
    const s2 = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    stream = await client.beta.sessions.events.stream(s2.id);
    const sent = await client.beta.sessions.events.send(s2.id, { events: [{ type: "user.define_outcome", description: "Write prose", rubric: { type: "file", file_id: rubricFile.id } }] });
    assert.equal((sent.data![0] as unknown as StreamEvent).max_iterations, null);
    assert.deepEqual((sent.data![0] as unknown as StreamEvent).rubric, { type: "file", file_id: rubricFile.id });
    events = persisted(await readUntilIdle(stream as never));
    const end = events.find((e) => e.type === "span.outcome_evaluation_end")!;
    assert.equal(end.result, "failed");
    assert.equal(events.filter((e) => e.type === "span.model_request_start").length, 1);
    assert.ok(textOf(graderBodies.at(-1)!.messages[0]!.content).includes(`<rubric>\n${RUBRIC}\n</rubric>`));
    assert.equal((await client.beta.sessions.retrieve(s2.id)).outcome_evaluations[0]!.result, "failed");
  });

  it("a grader answer that is no verdict fails the run with outcome_grader_failed; nothing is made up", async () => {
    verdicts.push("I think it is fine.", "Still not JSON.");
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.define_outcome", description: "A haiku", rubric: { type: "text", content: RUBRIC } }] });
    const events = persisted(await readUntilIdle(stream as never));
    const end = events.find((e) => e.type === "span.outcome_evaluation_end")!;
    assert.equal(end.result, "failed");
    assert.match(String(end.explanation), /^The grader could not evaluate this iteration: The grader's answer was not a verdict/);
    const error = events.find((e) => e.type === "session.error") as { error: { message: string } } | undefined;
    assert.ok(error, JSON.stringify(events.map((e) => e.type)));
    assert.match(error.error.message, /not a verdict/);
    assert.equal(events.at(-1)!.stop_reason!.type, "retries_exhausted");
    const read = await client.beta.sessions.retrieve(session.id);
    assert.equal(read.outcome_evaluations[0]!.result, "failed");
  });

  it("an interrupt ends the outcome as interrupted; one outcome at a time; bad events are 400s", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.define_outcome", description: "SLOW haiku", rubric: { type: "text", content: RUBRIC } }] });
    // While it is in progress, a second outcome is refused.
    await assert.rejects(
      client.beta.sessions.events.send(session.id, { events: [{ type: "user.define_outcome", description: "another", rubric: { type: "text", content: RUBRIC } }] }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /is still in progress/.test(err.message),
    );
    const inProgress = (await client.beta.sessions.retrieve(session.id)).outcome_evaluations[0]!.result;
    assert.ok(["pending", "running"].includes(inProgress), inProgress);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.interrupt" }] });
    const events = persisted(await readUntilIdle(stream as never));
    const end = events.find((e) => e.type === "span.outcome_evaluation_end")!;
    assert.deepEqual(end, {
      id: end.id,
      explanation: "The session was interrupted.",
      iteration: 0,
      outcome_evaluation_start_id: "",
      outcome_id: end.outcome_id,
      processed_at: end.processed_at,
      result: "interrupted",
      type: "span.outcome_evaluation_end",
      usage: { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_tokens: 0, output_tokens: 0 },
    });
    assert.equal(events.findIndex((e) => e.type === "user.interrupt") < events.indexOf(end), true);
    assert.equal((await client.beta.sessions.retrieve(session.id)).outcome_evaluations[0]!.result, "interrupted");

    const bad = async (ev: Record<string, unknown>, message: RegExp) =>
      assert.rejects(
        client.beta.sessions.events.send(session.id, { events: [ev as never] }),
        (err: unknown) => err instanceof Anthropic.BadRequestError && message.test(err.message),
      );
    await bad({ type: "user.define_outcome", description: "x" }, /rubric is required/);
    await bad({ type: "user.define_outcome", description: "x", rubric: { type: "url", url: "https://example.com" } }, /rubric.type must be 'text' or 'file'/);
    await bad({ type: "user.define_outcome", description: "x", rubric: { type: "text", content: RUBRIC }, max_iterations: 0 }, /max_iterations must be an integer from 1 to 20/);
    await bad({ type: "user.define_outcome", description: "x", rubric: { type: "text", content: RUBRIC }, max_iterations: 21 }, /max_iterations must be an integer from 1 to 20/);
    await bad({ type: "user.define_outcome", rubric: { type: "text", content: RUBRIC } }, /description is required/);
    await bad({ type: "user.define_outcome", description: "x", rubric: { type: "text", content: RUBRIC }, grader: "opus" }, /unknown field \\?"grader/);
    const png = await client.beta.files.upload({ file: await toFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]), "r.png", { type: "image/png" }) });
    await bad({ type: "user.define_outcome", description: "x", rubric: { type: "file", file_id: png.id } }, /is not UTF-8 text/);

    // initial_events: two outcomes reject the whole create, before any session exists.
    const before = (await client.beta.sessions.list()).data.length;
    const outcome = { type: "user.define_outcome", description: "x", rubric: { type: "text", content: RUBRIC } };
    await assert.rejects(
      client.beta.sessions.create({ agent: agentId, environment_id: envId, initial_events: [outcome, outcome] } as never),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /at most one user.define_outcome/.test(err.message),
    );
    assert.equal((await client.beta.sessions.list()).data.length, before);
    // One outcome in initial_events starts it with the create.
    const seeded = await client.beta.sessions.create({ agent: agentId, environment_id: envId, initial_events: [outcome] } as never);
    assert.ok(["pending", "running", "evaluating", "satisfied"].includes(seeded.outcome_evaluations[0]!.result));
  });
});
