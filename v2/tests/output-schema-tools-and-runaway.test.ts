/**
 * Regression tests for:
 * 1. Tool suppression when `outputSchema` is set on an agent with tools (e.g. `builtins: ["bash"]`):
 *    providers like OpenRouter/DeepSeek skip tool calls if `response_format: { type: "json_schema" }`
 *    is sent while tools are still in play. The core must omit `response_format` during tool-bearing
 *    turns and enforce `outputSchema` via a final no-tools `response_format` turn when the yielded
 *    answer does not already match the schema.
 * 2. Runaway-output guard: detects degenerate repeated-output loops and per-turn output token
 *    ceilings mid-stream. Only repetition gets two fresh attempts before `runaway_output`.
 */
import { buildLocalContainers, startContainerWorker } from "./helpers/container-worker.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { unstable_startWorker } from "wrangler";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CamelRun } from "../sdk/src/index.ts";
import { createProviderRequestHook } from "../worker/src/pi/models.ts";
import {
  detectDegenerateToolCall,
  detectRepetitionLoop,
  maxTurnOutputTokens,
  RunawayOutputGuard,
} from "../worker/src/pi/runaway-guard.ts";
import { payloadHasTools } from "../worker/src/pi/structured-output.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";
import { waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-output-schema-runaway-admin";
const VAULT_SECRET = "test-output-schema-runaway-vault-32b!";
const DAEMON_TOKEN = "test-output-schema-runaway-daemon-32!";

interface CapturedRequest {
  model?: string;
  tools?: unknown[];
  response_format?: Record<string, unknown>;
  messages?: Array<{ role?: string; content?: unknown; tool_calls?: unknown[] }>;
  max_tokens?: number;
  max_completion_tokens?: number;
}

type ProviderHandler = (req: CapturedRequest, res: ServerResponse, rawReq: IncomingMessage) => Promise<void> | void;

function sseChunk(obj: Record<string, unknown>): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}

function allMessagesText(messages: CapturedRequest["messages"]): string {
  return (messages ?? []).map((m) => messageText(m.content)).join("\n");
}

function hasToolResultMessage(messages: CapturedRequest["messages"]): boolean {
  return (messages ?? []).some((m) => m.role === "tool");
}

function errorCodeOf(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

/**
 * Streams SSE chunks to a client that is expected to abort mid-stream (the runaway-output guard), coupled to the
 * client instead of a wall clock: it writes until `gateChars` content chars have gone out, then writes nothing more
 * until the client closes the connection. A guard that trips before `gateChars` were consumed therefore always closes
 * the stream with the stub parked at the gate, however far the consumer lags behind the socket on a loaded runner.
 * Only if no close arrives within `holdMs` (the guard did not abort upstream) does it send the rest and end the
 * stream, so a broken guard fails the test's assertions instead of hanging it.
 */
async function streamUntilClientAborts(
  res: ServerResponse,
  chunks: Iterable<{ sse: string; chars: number }>,
  final: string,
  { gateChars, holdMs = 30_000 }: { gateChars: number; holdMs?: number },
): Promise<{ streamedChars: number; clientAborted: boolean }> {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  let isClosed = false;
  const closed = new Promise<void>((resolve) =>
    res.once("close", () => {
      isClosed = true;
      resolve();
    }),
  );
  let streamedChars = 0;
  let gated = false;
  for (const chunk of chunks) {
    if (isClosed) break;
    if (!gated && streamedChars >= gateChars) {
      gated = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([closed, new Promise<void>((r) => (timer = setTimeout(r, holdMs)))]);
      clearTimeout(timer);
      if (isClosed) break;
    }
    streamedChars += chunk.chars;
    res.write(chunk.sse);
  }
  const clientAborted = isClosed && !res.writableEnded;
  if (!isClosed) res.end(final);
  return { streamedChars, clientAborted };
}

describe("unit: provider-agnostic outputSchema withholding & runaway-output guard", () => {
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
  };

  it("omits structured output fields across openai-completions, responses, and gemini whenever tools are present", async () => {
    const hookFn = createProviderRequestHook({ getOutputSchema: () => schema });
    const fakeModel = (api: Api, provider = "openrouter") =>
      ({ id: "test-model", name: "Test", api, provider, baseUrl: "https://example.invalid", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 16_384 }) as Model<Api>;

    // 1. openai-completions with tools -> response_format withheld; without tools -> response_format injected
    const orWithTools = await hookFn(
      { model: fakeModel("openai-completions", "openrouter"), payload: { model: "m", messages: [], tools: [{ type: "function", function: { name: "bash" } }] } },
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.equal((orWithTools?.payload as Record<string, unknown> | undefined)?.response_format, undefined);
    const orNoTools = await hookFn(
      { model: fakeModel("openai-completions", "openrouter"), payload: { model: "m", messages: [] } },
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.ok((orNoTools?.payload as Record<string, unknown>).response_format);

    // 2. openai-responses with tools or additional_tools -> text.format withheld; without tools -> injected
    const respWithTools = await hookFn(
      { model: fakeModel("openai-responses", "openai"), payload: { model: "m", input: [{ type: "additional_tools", tools: [{ type: "function", name: "bash" }] }] } },
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.equal(respWithTools, undefined);
    const respNoTools = await hookFn(
      { model: fakeModel("openai-responses", "openai"), payload: { model: "m", input: [] } },
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.ok(((respNoTools?.payload as Record<string, unknown>).text as Record<string, unknown>)?.format);

    // 3. google-generative-ai with config.tools -> responseSchema withheld; without tools -> injected on config
    const gemWithTools = await hookFn(
      { model: fakeModel("google-generative-ai", "gemini"), payload: { model: "m", contents: [], config: { tools: [{ functionDeclarations: [{ name: "bash" }] }] } } },
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.equal(gemWithTools, undefined);
    const gemNoTools = await hookFn(
      { model: fakeModel("google-generative-ai", "gemini"), payload: { model: "m", contents: [], config: {} } },
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(((gemNoTools?.payload as Record<string, unknown>).config as Record<string, unknown>).responseSchema, schema);
    assert.equal(payloadHasTools({ tools: [] }), false);
  });

  it("matches the original suffix scan across seeded random and periodic inputs", () => {
    function reference(text: string, opts: Parameters<typeof detectRepetitionLoop>[1]) {
      const { minSpanChars = 3072, maxPeriodChars = 1024, minCycles = 6 } = opts ?? {};
      if (text.length < minSpanChars) return null;
      const last = text.length - 1;
      const upper = Math.min(maxPeriodChars, Math.floor(text.length / minCycles));
      for (let period = 1; period <= upper; period++) {
        if (text.charCodeAt(last - period) !== text.charCodeAt(last)) continue;
        if (period > 1 && text.charCodeAt(last - 1 - period) !== text.charCodeAt(last - 1)) continue;
        const mid = period >> 1;
        if (mid > 1 && text.charCodeAt(last - mid) !== text.charCodeAt(last - mid - period)) continue;
        let matched = 0;
        while (matched < text.length - period &&
          text.charCodeAt(last - matched) === text.charCodeAt(last - matched - period)) matched++;
        const spanChars = matched + period;
        const cycles = Math.floor(spanChars / period);
        if (spanChars >= minSpanChars && cycles >= minCycles) return { period, cycles, spanChars };
      }
      return null;
    }

    let seed = 127;
    const random = (n: number) => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
    const noise = (length: number) => Array.from({ length }, () => "abcΩ"[random(4)]).join("");
    for (const opts of [
      undefined,
      { minSpanChars: 17, maxPeriodChars: 9, minCycles: 2 },
      { minSpanChars: 4, maxPeriodChars: 16, minCycles: 1 },
      { minSpanChars: 90, maxPeriodChars: 7, minCycles: 12 },
    ]) {
      const check = (text: string) => assert.deepEqual(detectRepetitionLoop(text, opts), reference(text, opts));
      const min = opts?.minSpanChars ?? 3072;
      for (const length of [0, min - 1, min, min + 1]) {
        check("!".repeat(length));
        check(noise(length));
      }
      for (const period of [1, 2, 3, 7, 9, 10, 31, 511, 512, 513, 1024, 1025]) {
        const pattern = noise(period);
        for (let i = 0; i < 8; i++) {
          const length = i < 4 ? min + i - 2 : period * (opts?.minCycles ?? 6) + i - 5;
          const suffix = pattern.repeat(Math.ceil(length / period)).slice(0, length);
          check(noise(random(100)) + suffix);
          check(noise(length));
        }
      }
    }
  });

  for (const [type, blockSize] of [["text_delta", 3072], ["thinking_delta", 3071], ["toolcall_delta", 6144]] as const) {
    it(`handles 1 MiB of near-repetitions in ${type} without tripping`, () => {
      const guard = new RunawayOutputGuard();
      const block = "b" + "!".repeat(blockSize - 1);
      const size = 1 << 20;
      const stream = block.repeat(Math.ceil(size / blockSize)).slice(0, size);
      const start = performance.now();
      for (let offset = 0; offset < size; offset += 512) {
        const delta = stream.slice(offset, offset + 512);
        assert.equal(guard.observe({ type, contentIndex: 0, delta, partial: {} as never }), null);
      }
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 1000, `${type} took ${elapsed} ms`);
    });
  }

  it("reports only the original scan window even before the lazy trim", () => {
    const guard = new RunawayOutputGuard();
    const trip = guard.observe({ type: "text_delta", contentIndex: 0, delta: "!".repeat(12000), partial: {} as never });
    assert.deepEqual(trip?.repetition, { period: 1, cycles: 8192, spanChars: 8192 });
  });

  it("keeps interleaved tool arguments separate and checks inside large deltas", () => {
    const guard = new RunawayOutputGuard();
    const observe = (contentIndex: number, delta: string) =>
      guard.observe({ type: "toolcall_delta", contentIndex, delta, partial: {} as never });
    const half = "? 1".repeat(1500);
    assert.equal(observe(0, half), null);
    assert.equal(observe(1, half), null);
    assert.equal(observe(1, "unrelated"), null);
    assert.equal(observe(0, half + 'end"}')?.repetition?.period, 3);
  });

  it("allows large streamed tool arguments, including exact fixture patterns", () => {
    const rows = (line: (i: number) => string) => Array.from({ length: 4000 }, (_, i) => line(i)).join("\n");
    const fixtures = {
      code: rows(i => 'import { item' + i + ' } from "./items/item' + i + '";'),
      html: rows(i => '<div id="row-' + i + '"><span>value</span></div>'),
      svg: '<path d="M0 0L1 1"/>'.repeat(5000),
      json: JSON.stringify(Array.from({ length: 4000 }, (_, id) => ({ id, active: true, label: "example" }))),
      base64: Buffer.alloc(90_000).toString("base64"),
      csv: "0,0,0,0,0,0,0,0,0,0\n".repeat(5000),
      block: " ".repeat(80_000) + rows(i => " ".repeat(80) + "case " + i + ": break;"),
    };
    for (const [path, content] of Object.entries(fixtures)) {
      assert.ok(content.length > 80_000, path);
      assert.equal(detectDegenerateToolCall("write", { path, content }), null, path);
      const guard = new RunawayOutputGuard();
      const args = JSON.stringify({ path, content });
      for (let off = 0; off < args.length; off += 113) {
        const delta = args.slice(off, off + 113);
        assert.equal(guard.observe({ type: "toolcall_delta", contentIndex: 0, delta, partial: {} as never }), null, path);
      }
    }
  });

  it("blocks repeated shell stages and periodic final arguments even without deltas", () => {
    const bash = (command: string) => detectDegenerateToolCall("bash", { command })?.kind;
    const incident = "grep -oE ... /tmp/z; head starter.js; git status --short | head -30 | cut -c1-120 | head"
      + "|cat".repeat(450) + "; pwd" + " | cat".repeat(120);
    assert.equal(bash(incident), "repeated_shell_stage");
    assert.equal(bash("; true".repeat(100)), "repeated_shell_stage");
    for (const connector of ["|", "&&", "||", ";\n\n"]) {
      assert.equal(bash("true" + (connector + " true").repeat(64) + "; pwd"), "repeated_shell_stage");
    }
    for (const opener of ["cat <<EOF", "echo $((1 << 4))", "echo '<<EOF'"]) {
      assert.equal(bash(opener + "\nhead" + "|cat".repeat(100)), "repeated_shell_stage");
    }
    assert.equal(bash("echo " + "? 1".repeat(2000)), "repetition_loop");
    const content = "? 1".repeat(12000);
    assert.equal(detectDegenerateToolCall("write", { content })?.kind, "repetition_loop");
    assert.equal(detectDegenerateToolCall("custom", { items: [{ content: content.repeat(2) + "done" }] })?.kind, "repetition_loop");
  });

  it("allows quoted shell data, closed heredocs, base64 and varied commands", () => {
    const body = "repeat me\n".repeat(6000) + "|cat".repeat(450);
    for (const command of [
      "cat <<'EOF'\n" + body + "\nEOF",
      'cat <<-"END"\n' + body + "\n\tEND",
      "echo '" + "|cat".repeat(100) + "'",
      'echo "escaped \\"' + "|cat".repeat(100) + '"',
      "echo " + "\\|cat".repeat(100),
      "echo x" + "|cat".repeat(63),
      Array.from({ length: 200 }, (_, i) => "echo " + i).join("\n"),
      'echo "' + Buffer.alloc(45_000).toString("base64") + '" | base64 -d > out.bin',
      "cat a | grep x | sort | uniq | head -20 | awk '{print $1}' | cut -c1-10 | wc -l",
    ]) assert.equal(detectDegenerateToolCall("bash", { command }), null);
  });

  it("detectRepetitionLoop catches degenerate cycles, ignores normal varied prose/code, and allows modest tool argument repetition", () => {
    const normal = Array.from({ length: 200 }, (_, i) => `Step ${i}: check file_${i}.ts -> result=${i * 37}\n`).join("");
    assert.equal(detectRepetitionLoop(normal), null);
    assert.equal(detectRepetitionLoop("=".repeat(200)), null, "short divider must not false-positive");

    const loop = "Wait, let me verify the schema again. ".repeat(100);
    const match = detectRepetitionLoop(loop);
    assert.ok(match, "expected repetition loop match");
    assert.equal(match.period, "Wait, let me verify the schema again. ".length);
    assert.ok(match.cycles >= 6 && match.spanChars >= 3_072);

    // No effort-based default cap: only explicit caller cap or model catalog maxTokens.
    assert.equal(maxTurnOutputTokens(131_072), 131_072);
    assert.equal(maxTurnOutputTokens(943_718), 943_718);
    assert.equal(maxTurnOutputTokens(131_072, 4096), 4096);
    assert.equal(maxTurnOutputTokens(undefined), undefined);

    // Repetition guard does NOT flag repeated toolcall_delta payloads (e.g. writing ~10 KB of repeated CSV rows).
    const guard = new RunawayOutputGuard({ maxOutputTokens: maxTurnOutputTokens(131_072) });
    const row = "0,0,0,0,0,0,0,0,0,0\n";
    for (let i = 0; i < 600; i++) {
      const trip = guard.observe({ type: "toolcall_delta", contentIndex: 0, delta: row, partial: {} as never });
      assert.equal(trip, null, `toolcall_delta should not trigger repetition guard at chunk ${i}`);
    }
    assert.ok(guard.estimatedOutputTokens > 2_500);

    // Non-repeating output > 32,768 tokens (e.g. ~38k tokens = 153 KB) is NOT aborted when under model maxTokens (131,072).
    const largeGuard = new RunawayOutputGuard({ maxOutputTokens: maxTurnOutputTokens(131_072) });
    for (let i = 0; i < 4500; i++) {
      const line = `unique-item-${String(i).padStart(6, "0")}-val-${(i * 2654435761) >>> 0}\n`;
      const trip = largeGuard.observe({ type: "text_delta", contentIndex: 0, delta: line, partial: {} as never });
      assert.equal(trip, null, `legitimate ~38k-token turn within 131k catalog maxTokens must not trip at line ${i}`);
    }
    assert.ok(largeGuard.estimatedOutputTokens > 35_000);
  });

  it("bounds character reads when all 1024 periods have long partial matches", () => {
    const tail = ("b" + "!".repeat(3071)).repeat(3).slice(-8192);
    let reads = 0;
    const counted = {
      length: tail.length,
      charCodeAt(index: number) {
        reads++;
        return tail.charCodeAt(index);
      },
    };
    assert.equal(detectRepetitionLoop(counted as unknown as string), null);
    // Two reads per extension and at most one failed comparison per period.
    assert.ok(reads <= 2 * (tail.length + 1024), String(reads));
  });
});

describe("outputSchema with tools + runaway-output guard (E2E with local camelfsd)", { timeout: 120_000 }, () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let providerServer: Server;
  let providerUrl: string;
  let activeHandler: ProviderHandler;
  const capturedRequests: CapturedRequest[] = [];

  before(async () => {
    activeHandler = (_req, res) => {
      res.writeHead(500);
      res.end("no handler configured");
    };
    providerServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedRequest) : {};
      capturedRequests.push(body);
      await activeHandler(body, res, req);
    });
    await new Promise<void>((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
    providerUrl = `http://127.0.0.1:${(providerServer.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-schema-runaway-"));
    chmodSync(tempDir, 0o711);
    containers = await buildLocalContainers(tempDir, DAEMON_TOKEN, () => workerUrl);

    worker = await startContainerWorker(tempDir, {
      config: "wrangler.schema-runaway-test.json",
      name: "camelrun-v2-schema-runaway-test",
      bucket: "camelrun-camelfs-schema-runaway-test",
      compatibility_date: "2026-11-05",
      codemode: true,
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_URL: "",
        CAMELFS_CONTAINER_URL: containers.controlUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
        CAMELFS_CONTAINER_INSTANCE: "standard-2",
        CAMELFS_PREWARM: "never",
        CAMELFS_VM_IDLE_TIMEOUT_S: "15",
        CAMELFS_TEST_HOOKS: "true",
        DEFAULT_MODEL: "mock/default",
      },
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);
  });

  after(() =>
    teardownAll([
      ["dispose worker", () => worker?.dispose()],
      ["close providerServer", () => new Promise<void>((r) => providerServer?.close(() => r()))],
      ["stop containers", () => containers?.close()],
      ["remove tempDir", () => tempDir && rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })],
    ]),
  );

  async function newClient(name: string) {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name,
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    await camel.providers.set("openrouter", { apiKey: "fake-openrouter-key", baseUrl: `${providerUrl}/v1` });
    return camel;
  }

  const VERIFY_SCHEMA = {
    type: "object",
    properties: {
      token: { type: "string" },
      ranBash: { type: "boolean" },
    },
    required: ["token", "ranBash"],
    additionalProperties: false,
  };

  it("model that refuses tools when response_format is present calls bash and returns schema-valid output via no-tools finalization", async () => {
    capturedRequests.length = 0;
    const camel = await newClient("schema-bash-finalize");
    try {
      activeHandler = (body, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        const hasResponseFormat = Boolean(body.response_format);
        const transcript = allMessagesText(body.messages);

        // Simulate OpenRouter/DeepSeek tool suppression: if response_format is sent alongside tools,
        // the model skips tool calls and emits a placeholder JSON answer.
        if (hasTools && hasResponseFormat) {
          res.end(
            sseChunk({
              id: "chatcmpl-suppressed",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: JSON.stringify({ token: "placeholder", ranBash: false }) },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            }) + "data: [DONE]\n\n",
          );
          return;
        }

        // Turn 1 (tools present, no response_format): emit a real bash tool call.
        if (hasTools && !hasToolResultMessage(body.messages)) {
          res.end(
            sseChunk({
              id: "chatcmpl-tool",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_bash_1",
                        type: "function",
                        function: { name: "bash", arguments: JSON.stringify({ command: "echo BASH_TOKEN_42" }) },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 18 },
            }) + "data: [DONE]\n\n",
          );
          return;
        }

        // Turn 2 (tools present, after bash ran): answer in plain English (not JSON) so the core
        // must enforce outputSchema via a final no-tools response_format turn.
        if (hasTools) {
          assert.ok(transcript.includes("BASH_TOKEN_42"), "bash tool output should be in Turn 2 transcript");
          res.end(
            sseChunk({
              id: "chatcmpl-prose",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Bash ran successfully and printed the verification token." },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 180, completion_tokens: 15 },
            }) + "data: [DONE]\n\n",
          );
          return;
        }

        // Final turn (no tools, response_format json_schema present): format the bash result as valid JSON.
        assert.equal(body.response_format?.type, "json_schema", "finalization turn must send response_format: json_schema");
        assert.equal(body.tools, undefined, "finalization turn must omit tools");
        const tokenMatch = /BASH_TOKEN_42/.exec(transcript);
        res.end(
          sseChunk({
            id: "chatcmpl-final",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: JSON.stringify({ token: tokenMatch ? tokenMatch[0] : "missing", ranBash: Boolean(tokenMatch) }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 220, completion_tokens: 16 },
          }) + "data: [DONE]\n\n",
        );
      };

      const agent = await camel.agents.upsert("schema-bash-agent", {
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        builtins: ["bash"],
      });
      const run = await agent.run("Run `echo BASH_TOKEN_42` via bash and return the token.", {
        outputSchema: VERIFY_SCHEMA,
      });

      assert.equal(run.status, "completed", JSON.stringify(run));
      assert.ok(
        run.toolCalls.some((tc) => tc.name === "bash"),
        `expected bash tool call, got toolCalls=${JSON.stringify(run.toolCalls)} requests=${capturedRequests.length}`,
      );
      assert.deepEqual(run.output, { token: "BASH_TOKEN_42", ranBash: true });
      assert.equal(run.outputGrade?.status, "valid", JSON.stringify(run.outputGrade));
      assert.equal(capturedRequests.length, 3, "tool call -> prose answer -> no-tools response_format finalization");
      assert.equal(capturedRequests[0]!.response_format, undefined, "Turn 1 with tools must not send response_format");
      assert.equal(capturedRequests[1]!.response_format, undefined, "Turn 2 with tools must not send response_format");
      assert.equal(capturedRequests[2]!.tools, undefined, "Turn 3 finalization must not send tools");
      assert.equal(capturedRequests[2]!.response_format?.type, "json_schema", "Turn 3 finalization must send json_schema");
    } finally {
      await camel.close();
    }
  });

  it("bash agent that already returns valid JSON skips the extra finalization turn", async () => {
    capturedRequests.length = 0;
    const camel = await newClient("schema-bash-fastpath");
    try {
      activeHandler = (body, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        const transcript = allMessagesText(body.messages);
        if (hasTools && body.response_format) {
          res.end(
            sseChunk({
              id: "chatcmpl-suppressed",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: JSON.stringify({ token: "placeholder", ranBash: false }) },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            }) + "data: [DONE]\n\n",
          );
          return;
        }
        if (hasTools && !hasToolResultMessage(body.messages)) {
          res.end(
            sseChunk({
              id: "chatcmpl-tool",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_bash_fast",
                        type: "function",
                        function: { name: "bash", arguments: JSON.stringify({ command: "echo FAST_OK_99" }) },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 18 },
            }) + "data: [DONE]\n\n",
          );
          return;
        }
        res.end(
          sseChunk({
            id: "chatcmpl-json",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: JSON.stringify({ token: "FAST_OK_99", ranBash: true }) },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 160, completion_tokens: 16 },
          }) + "data: [DONE]\n\n",
        );
      };

      const agent = await camel.agents.upsert("schema-bash-fast-agent", {
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        builtins: ["bash"],
      });
      const run = await agent.run("Run `echo FAST_OK_99` via bash and reply with JSON.", {
        outputSchema: VERIFY_SCHEMA,
      });

      assert.equal(run.status, "completed", JSON.stringify(run));
      assert.ok(run.toolCalls.some((tc) => tc.name === "bash"));
      assert.deepEqual(run.output, { token: "FAST_OK_99", ranBash: true });
      assert.equal(run.outputGrade?.status, "valid");
      assert.equal(capturedRequests.length, 2, "valid JSON after bash finishes without an extra finalization turn");
    } finally {
      await camel.close();
    }
  });

  it("tool-less agent with outputSchema still sends response_format on turn 1", async () => {
    capturedRequests.length = 0;
    const camel = await newClient("schema-notools");
    try {
      activeHandler = (body, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          sseChunk({
            id: "chatcmpl-direct",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: JSON.stringify({ token: "direct", ranBash: false }) },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 14 },
          }) + "data: [DONE]\n\n",
        );
      };

      const agent = await camel.agents.upsert("schema-notools-agent", {
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        builtins: [],
        history: { enabled: false },
      } as Parameters<typeof camel.agents.upsert>[1]);
      const run = await agent.run("Return direct JSON.", { outputSchema: VERIFY_SCHEMA });
      assert.equal(run.status, "completed", JSON.stringify(run));
      assert.deepEqual(run.output, { token: "direct", ranBash: false });
      assert.equal(capturedRequests.length, 1);
      assert.equal(capturedRequests[0]!.response_format?.type, "json_schema");
    } finally {
      await camel.close();
    }
  });

  it("aborts all three looping reasoning streams early, then fails without a transport retry", async () => {
    capturedRequests.length = 0;
    const streams: ReturnType<typeof streamUntilClientAborts>[] = [];
    const camel = await newClient("runaway-repeat");
    try {
      activeHandler = async (_body, res) => {
        const phrase = "Wait, let me double check the JSON schema format again. ";
        function* loop() {
          for (let i = 0; i < 4000; i++) {
            yield {
              chars: phrase.length,
              sse: sseChunk({
                id: "chatcmpl-loop",
                choices: [{ index: 0, delta: { role: i === 0 ? "assistant" : undefined, reasoning_content: phrase }, finish_reason: null }],
              }),
            };
          }
        }
        // The guard trips by ~3.6k chars (6 repeats spanning >= 3,072 chars, checked every 512); stop at 3x that.
        const upstream = streamUntilClientAborts(
          res,
          loop(),
          sseChunk({
            id: "chatcmpl-loop",
            choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 99_000 },
          }) + "data: [DONE]\n\n",
          { gateChars: 12_000 },
        );
        streams.push(upstream);
        await upstream;
      };

      const agent = await camel.agents.upsert("runaway-repeat-agent", {
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        builtins: [],
      });
      const run = await agent.run("Trigger repeated output loop", { throwOnError: false });
      assert.equal(run.status, "failed", `expected failed runaway run, got: ${JSON.stringify(run)}`);
      assert.equal(errorCodeOf(run.error), "runaway_output", JSON.stringify(run.error));
      assert.equal(capturedRequests.length, 3);
      assert.deepEqual((await Promise.all(streams)).map(s => s.clientAborted), [true, true, true]);
      const retries = (await agent.events({ runId: run.id })).filter(e => e.type === "runaway.retry");
      assert.deepEqual(retries.map(e => [e.attempt, e.channel]), [[2, "thinking"], [3, "thinking"]]);
      assert.doesNotMatch(JSON.stringify(await agent.history()), /double check the JSON/);
      assert.ok(
        run.usage.outputTokens >= 3 * 768 && run.usage.outputTokens < 10_000,
        `expected bounded outputTokens, got ${run.usage.outputTokens}`,
      );
    } finally {
      await camel.close();
    }
  });

  it("aborts a bash argument loop mid-call (CE-124) and executes only the clean retry", async () => {
    capturedRequests.length = 0;
    const camel = await newClient("runaway-bash");
    let upstreamDone: ReturnType<typeof streamUntilClientAborts> | undefined;
    try {
      activeHandler = async (body, res) => {
        if (capturedRequests.length > 1) {
          const done = hasToolResultMessage(body.messages);
          const delta = done
            ? { role: "assistant", content: JSON.stringify({ token: "CLEAN", ranBash: true }) }
            : { role: "assistant", tool_calls: [{ index: 0, id: "call_good", type: "function",
                function: { name: "bash", arguments: JSON.stringify({ command: "test ! -e bad-attempt && echo CLEAN" }) } }] };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(sseChunk({
            id: done ? "chatcmpl-answer" : "chatcmpl-good",
            choices: [{ index: 0, delta, finish_reason: done ? "stop" : "tool_calls" }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }) + "data: [DONE]\n\n");
          return;
        }
        const args = JSON.stringify({ command: "touch bad-attempt; echo " + "? 1".repeat(29_000) });
        function* loop() {
          for (let off = 0; off < args.length; off += 128) {
            const slice = args.slice(off, off + 128);
            const call = {
              index: 0,
              ...(off === 0 ? { id: "call_loop", type: "function" } : {}),
              function: { ...(off === 0 ? { name: "bash" } : {}), arguments: slice },
            };
            const delta = { role: off === 0 ? "assistant" : undefined, tool_calls: [call] };
            yield { chars: slice.length, sse: sseChunk({
              id: "chatcmpl-bash-loop", choices: [{ index: 0, delta, finish_reason: null }],
            }) };
          }
        }
        upstreamDone = streamUntilClientAborts(res, loop(), "data: [DONE]\n\n", { gateChars: 45_000 });
        await upstreamDone;
      };
      const agent = await camel.agents.upsert("runaway-bash-agent", {
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        builtins: ["bash"],
      });
      const run = await agent.run("Trigger bash argument loop", { outputSchema: VERIFY_SCHEMA, throwOnError: false });
      assert.ok((await upstreamDone)?.clientAborted);
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.equal(run.outputGrade?.status, "valid");
      assert.equal(capturedRequests.length, 3);
      assert.deepEqual(capturedRequests[1], capturedRequests[0]);
      assert.equal(capturedRequests[1]!.response_format, undefined);
      assert.deepEqual(run.toolCalls.map(tc => [tc.name, tc.ok]), [["bash", true]]);
      const result = capturedRequests[2]!.messages?.find(m => m.role === "tool");
      assert.match(messageText(result?.content), /CLEAN/);
      const retries = (await agent.events({ runId: run.id })).filter(e => e.type === "runaway.retry");
      assert.deepEqual(retries.map(e => [e.attempt, e.channel]), [[2, "toolcall"]]);
      assert.match(String(retries[0]!.reason), /3-char pattern across \d+ chars in toolcall/);
      const history = await agent.history();
      assert.match(JSON.stringify(history), /CLEAN/);
      assert.doesNotMatch(JSON.stringify([history, capturedRequests]), /call_loop|touch bad-attempt|\? 1\? 1/);
      assert.ok(run.usage.outputTokens >= 6144 / 4 + 40);
    } finally {
      await camel.close();
    }
  });

  async function checkPipelineRecovery(delivery: "fragmented" | "single-chunk") {
    capturedRequests.length = 0;
    const camel = await newClient("guard-recovery-" + delivery);
    try {
      // Even on regression, leave evidence and exit before spawning hundreds of processes.
      const commands = [
        "touch guard-marker; exit 0; echo x" + "|cat".repeat(450) + "; pwd",
        "test ! -e guard-marker && echo RECOVERED",
      ];
      activeHandler = (_, res) => {
        const turn = capturedRequests.length;
        const command = commands[turn - 1];
        const id = "chatcmpl-guard-" + turn;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (command) {
          const args = JSON.stringify({ command });
          const chunkSize = delivery === "single-chunk" ? args.length : 100;
          for (let i = 0; i < args.length; i += chunkSize) {
            const delta = {
              ...(i === 0 ? { role: "assistant" } : {}),
              tool_calls: [{
                index: 0, ...(i === 0 ? { id: "call_guard_" + turn, type: "function" } : {}),
                function: { ...(i === 0 ? { name: "bash" } : {}), arguments: args.slice(i, i + chunkSize) },
              }],
            };
            res.write(sseChunk({ id, choices: [{ index: 0, delta, finish_reason: null }] }));
          }
        }
        res.end(sseChunk({
          id, choices: [{
            index: 0, delta: command ? {} : { role: "assistant", content: "Done." },
            finish_reason: command ? "tool_calls" : "stop",
          }],
          usage: { prompt_tokens: 100, completion_tokens: 500 },
        }) + "data: [DONE]\n\n");
      };
      const agent = await camel.agents.upsert("guard-recovery", {
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        builtins: ["bash"],
      });
      const run = await agent.run("Check the workspace with bash.", { throwOnError: false });
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.equal(capturedRequests.length, 3);
      const lastTool = (turn: number) => messageText(capturedRequests[turn - 1]!.messages?.findLast(m => m.role === "tool")?.content);
      assert.match(lastTool(2), /degenerate repeated command.*not executed/);
      assert.match(lastTool(3), /RECOVERED/);
    } finally {
      await camel.close();
    }
  }

  it("rejects a fragmented repeated pipeline before dispatch and recovers on turn 2", () =>
    checkPipelineRecovery("fragmented"));

  it("rejects a repeated pipeline delivered in a single argument chunk before dispatch and recovers on turn 2", () =>
    checkPipelineRecovery("single-chunk"));

  it("write tool call with ~10 KB of repeated lines is NOT aborted by the repetition guard", async () => {
    capturedRequests.length = 0;
    const camel = await newClient("write-repeated-lines");
    try {
      const repeatedContent = "0,0,0,0,0,0,0,0,0,0\n".repeat(520); // 10,400 bytes of exact periodic repetition
      const toolArgsJson = JSON.stringify({ path: "zeros.csv", content: repeatedContent });

      activeHandler = async (body, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (!hasToolResultMessage(body.messages)) {
          // Stream the ~10 KB write tool call arguments in 256-byte chunks so toolcall_delta fires repeatedly.
          const chunkSize = 256;
          for (let off = 0; off < toolArgsJson.length; off += chunkSize) {
            const slice = toolArgsJson.slice(off, off + chunkSize);
            res.write(
              sseChunk({
                id: "chatcmpl-write-csv",
                choices: [
                  {
                    index: 0,
                    delta: {
                      ...(off === 0 ? { role: "assistant" } : {}),
                      tool_calls: [
                        {
                          index: 0,
                          ...(off === 0 ? { id: "call_write_csv", type: "function" } : {}),
                          function: {
                            ...(off === 0 ? { name: "write" } : {}),
                            arguments: slice,
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            );
          }
          res.end(
            sseChunk({
              id: "chatcmpl-write-csv",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 100, completion_tokens: 2700 },
            }) + "data: [DONE]\n\n",
          );
          return;
        }

        res.end(
          sseChunk({
            id: "chatcmpl-write-done",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Wrote zeros.csv with 520 repeated rows." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 200, completion_tokens: 12 },
          }) + "data: [DONE]\n\n",
        );
      };

      const agent = await camel.agents.upsert("write-repeated-agent", {
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        builtins: ["files"],
      });
      const run = await agent.run("Write zeros.csv with 520 rows of zeros.", { throwOnError: false });

      assert.equal(run.status, "completed", `expected completed run, got: ${JSON.stringify(run)}`);
      assert.ok(run.toolCalls.some((tc) => tc.name === "write"), `expected write tool call: ${JSON.stringify(run.toolCalls)}`);
      assert.equal(capturedRequests.length, 2);
      const refreshed = await camel.agents.get(agent.id);
      const written = await camel.repos.read(refreshed.repoId!, { path: "zeros.csv" });
      assert.equal(written.content, repeatedContent, "full ~10 KB repeated file content must be written intact");
    } finally {
      await camel.close();
    }
  });

  it("runaway-output guard allows large non-repeating output within model maxTokens and enforces explicit/catalog maxTokens cap", async () => {
    capturedRequests.length = 0;
    let upstreamDone: ReturnType<typeof streamUntilClientAborts> | undefined;
    const camel = await newClient("runaway-cap");
    try {
      // Configure a BYOK model with an explicit small maxTokens (2048) to verify the guard enforces catalog/explicit
      // maxTokens if a provider ignores max_tokens, without inventing an arbitrary lower cap on larger models.
      await camel.providers.set("openrouter", {
        apiKey: "fake-openrouter-key",
        baseUrl: `${providerUrl}/v1`,
        models: {
          "test/small-cap": { contextWindow: 32_768, maxTokens: 2048 },
        },
      } as Parameters<typeof camel.providers.set>[1]);

      activeHandler = async (_body, res) => {
        // Up to ~40k chars (~10k tokens) of distinct non-repeating lines — well past the model's 2048 maxTokens.
        function* lines() {
          for (let i = 0; i < 1000; i++) {
            const line = `unique-item-${String(i).padStart(6, "0")}-val-${(i * 2654435761) >>> 0}\n`;
            yield {
              chars: line.length,
              sse: sseChunk({
                id: "chatcmpl-huge",
                choices: [{ index: 0, delta: { role: i === 0 ? "assistant" : undefined, content: line }, finish_reason: null }],
              }),
            };
          }
        }
        // The guard trips past 2048 tokens (~8.2k chars at 4 chars/token); stop at 2x that and wait for the abort.
        upstreamDone = streamUntilClientAborts(
          res,
          lines(),
          sseChunk({
            id: "chatcmpl-huge",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 10_000 },
          }) + "data: [DONE]\n\n",
          { gateChars: 16_384 },
        );
        await upstreamDone;
      };

      const agent = await camel.agents.upsert("runaway-cap-agent", {
        model: "openrouter/test/small-cap",
        builtins: [],
      });
      const run = await agent.run("Trigger output past model maxTokens", { throwOnError: false });
      const upstream = await upstreamDone;

      assert.equal(run.status, "failed", `expected failed runaway run, got: ${JSON.stringify(run)}`);
      assert.equal(errorCodeOf(run.error), "runaway_output", JSON.stringify(run.error));
      assert.equal(capturedRequests.length, 1, "runaway_output must not trigger transient provider retries");
      assert.ok(
        upstream?.clientAborted,
        `expected the guard to abort the upstream stream near model maxTokens=2048 (upstream=${JSON.stringify(upstream)})`,
      );
      // The guard counts what it consumed, not what the stub wrote: it trips on the first ~40-char line that takes the
      // estimate past 2048 tokens, so the billed estimate lands within one line of the cap whatever the timing.
      const outputTokens = run.usage.outputTokens ?? 0;
      assert.ok(
        outputTokens > 2048 && outputTokens <= 2048 + 16,
        `expected the guard to stop within one line of maxTokens=2048, got outputTokens=${outputTokens}`,
      );
    } finally {
      await camel.close();
    }
  });
});
