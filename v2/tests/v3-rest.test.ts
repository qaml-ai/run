import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_PREFIX, STATUS, UNASSIGNED, UNTITLED_AGENT, sessionStatus, storedErrorCode, v3ErrorCode } from "../worker/src/v3/model.ts";
import { approvalPerson, approvalPrompt } from "../worker/src/lib/approval.ts";
import { assertRepoWriteSize, REPO_WRITE_JSON_MAX_BYTES } from "../worker/src/camelfs/write-size.ts";
import { redactSecretPatterns } from "../worker/src/lib/secret-patterns.ts";
import { emailRunTitle, runTitle } from "../worker/src/agent/run-title.ts";
import { API_ERROR_CODES } from "../worker/src/lib/error-codes.ts";
import { project, projectResponse } from "../worker/src/v3/wire.ts";
import type { TenantDO as FixtureTenant } from "./fixtures/v3-rest-worker.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { CamelRunV3 } from "../sdk/src/v3.ts";
import { sealConsoleSession } from "../ingress/console.ts";
import ingress from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { ORIGIN } from "./helpers/onboarding.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { until } from "./helpers/run-report.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

test("approval names normalize channel text without treating an ID as a display name", () => {
  const id = "channel:email:buyer@example.org";
  assert.deepEqual(approvalPerson(id, " Jean\r\n  Dupont "), { id, name: "Jean Dupont" });
  for (const name of ["", " ", "A\u202eB", "A\x00B", "a".repeat(501), undefined]) {
    assert.deepEqual(approvalPerson(id, name), { id });
  }
  assert.equal(approvalPerson(null, "Jean Dupont"), undefined);
  assert.deepEqual(approvalPerson("Acme Corp"), { id: "Acme Corp" });
  assert.deepEqual(approvalPerson(id, "山田 太郎"), { id, name: "山田 太郎" });
  for (const unsafe of ["a\nb", "a\tb", "a\u202eb", "a\u2028b"]) assert.equal(approvalPerson(unsafe), undefined);
});

test("the 32 MiB repository write limit includes metadata, JSON escaping and UTF-8 bytes", () => {
  const put = { path: "uploads/id/test.txt", content: "é" + "\n".repeat(512) };
  const write = { ref: "refs/heads/main", holder: "agt_test", author: "tenant:test", puts: [put] };
  put.content += "x".repeat(REPO_WRITE_JSON_MAX_BYTES - Buffer.byteLength(JSON.stringify(write)));
  assertRepoWriteSize(write);
  put.content += "x";
  assert.throws(() => assertRepoWriteSize(write), { status: 413, code: "request_too_large" });
});

test("the RPC guard counts both bytes of each code unit of a mixed-width string", () => {
  const write = { ref: "main", puts: [{ path: "uploads/id/a", content: "x".repeat(16 * 1024 * 1024) + "界" }] };
  assert.throws(() => assertRepoWriteSize(write), { status: 413, code: "request_too_large" });
});

test("approval substitutions preserve complete values and never expand argument text twice", () => {
  const format = (value: unknown) => approvalPrompt("refund", { value }, "{{value}}");
  for (const value of [null, undefined, [], {}, "   ", "x".repeat(501)]) {
    assert.ok(!("summary" in format(value)));
  }
  assert.ok(!("summary" in approvalPrompt("refund", {}, "{{constructor}}")));
  for (const value of ["x".repeat(500), "{{value}}", false, 0]) {
    const result = format(value);
    assert.ok("summary" in result);
    assert.equal(result.summary, String(value));
  }
});

test("approval summaries stay on one line without altering tool arguments", () => {
  const args = Object.freeze({ summary: "  Refund\r\n\t$240\u2028on\u00a0 order   #51302  " });
  assert.deepEqual(approvalPrompt("refund", args, " {{summary}} "), {
    tool: "refund", args, message: "Approve execution of tool 'refund'?",
    summary: "Refund $240 on order #51302",
  });
  for (const control of ["\x1b", "\x00", "\x0b", "\x7f", "\x85", "\u061c", "\u200f", "\u202e", "\u2069"]) {
    const summary = "Refund $" + control + "240";
    assert.ok(!("summary" in approvalPrompt("refund", { summary }, "{{summary}}")));
    assert.ok(!("summary" in approvalPrompt("refund", {}, summary)));
  }
});

test("run titles use only plain prompt text and reject credentials before clipping", () => {
  assert.equal(runTitle("  Hello\n \tworld  "), "Hello world");
  assert.equal(runTitle("Pay\u202e\x85now\u2069"), "Pay now");
  assert.equal(runTitle("a".repeat(119) + "🌵more"), "a".repeat(119) + "🌵");
  for (const input of [undefined, "  ", { text: "tool result" }, ["file"], "password=example",
    "a".repeat(115) + " Bearer example", "data:image/png;base64,example"]) {
    assert.equal(runTitle(input), null);
  }
});

test("titles reject channel credentials before clipping and only fall back for empty subjects", () => {
  const suffix = "A_1-b".repeat(7);
  for (const value of ["xoxb-", "xoxp-", "xoxe-", "xapp-"].map(prefix => prefix + "1234567890-abcdef").concat("123456789:" + suffix)) {
    assert.equal(runTitle("a".repeat(115) + " " + value), null);
    assert.equal(runTitle("a".repeat(4095) + " " + value + "x".repeat(500)), null);
    assert.equal(emailRunTitle(value, "Clean body"), null);
  }
  assert.equal(emailRunTitle("\u202e\x00 \u2066", "Clean body"), "Clean body");
  assert.equal(runTitle(" ".repeat(4210) + "123456789:" + suffix), null);
  assert.equal(runTitle("<@U123> <#C123|help> Billing help", "slack"), "Billing help");
  assert.equal(runTitle("@alice Please help", "telegram"), "Please help");
  for (const kind of ["slack", "telegram"]) {
    assert.equal(runTitle("Contact me@example.org", kind), null);
    assert.equal(runTitle("<@U123> 123456789:" + suffix, kind), null);
  }
});

test("titles suppress copied pairing commands and links even without a channel hint", () => {
  const code = "0123456789abcdef01";
  const link = `https://t.me/supportbot?start=${code}`;
  for (const channel of [undefined, "telegram", "slack", "http", "email", "console-test"]) {
    for (const message of [
      link, `<${link}|Pair here>`, `tg://resolve?domain=supportbot&start=${code}`,
      `t.me/supportbot/app?startapp=${code}`, `?subject=pair%20${code}`,
      `hello\npair ${code}`, `Re: pair ${code}`, `PaIr\n${code}\nhello`,
      `Subject: Fwd: > /start ${code}`, `> pair\n> ${code}`, `"/pair ${code}"`,
      `/start@supportbot ${code}`, "a".repeat(110) + " pair " + code,
    ]) assert.equal(runTitle(message, channel), null);
    for (const message of ["start onboarding", "Pair bluetooth"]) assert.equal(runTitle(message, channel), message);
  }
  assert.equal(emailRunTitle("Re: pair " + code, "Clean reply"), null);
  assert.equal(emailRunTitle("", "Reply\n> " + link), null);
});

test("titles suppress standalone, labeled, quoted and URL-encoded pairing codes across sources", () => {
  const code = "0123456789abcdef01";
  const link = `https://t.me/supportbot?start=${code}`;
  for (const message of [
    code, code.toUpperCase(), `Pairing code: ${code}`, JSON.stringify({ pairingCode: code }),
    `%3D${code}%26`, encodeURIComponent(link), link.replace(/./g, c => "%" + c.charCodeAt(0).toString(16)),
    `bad %ZZ then pair%20${code}`, `&gt; pair &gt; ${code}`, `“${code}”`, `_${code}_`,
    `pair - ${code}`, `pair(${code})`, "x".repeat(115) + " " + code,
  ]) {
    for (const channel of [undefined, "telegram", "slack", "http", "email", "console-test"]) {
      assert.equal(runTitle(message, channel), null);
    }
    assert.equal(emailRunTitle(message, "Clean reply"), null);
  }
  for (const ordinary of ["start onboarding", "Pair bluetooth", code.slice(1), "a" + code, code + "f", "%61".repeat(19)]) {
    assert.equal(runTitle(ordinary), ordinary);
  }
});

test("titles never use a partial credential scan", () => {
  for (const length of [4300, 9000]) {
    const part = "a".repeat(length);
    for (const input of [`https://user:${part}@example.org`, `eyJ${part}.payload.signature`, `Bearer${" ".repeat(length)}value`]) {
      assert.equal(runTitle(input), null);
      assert.equal(emailRunTitle(input, "Clean body"), null);
    }
  }
  const spaces = " ".repeat(4300);
  assert.equal(runTitle("Invoice question" + spaces + "details"), "Invoice question details");
  assert.equal(emailRunTitle(spaces, "Clean body"), "Clean body");
  assert.equal(runTitle("a".repeat(65_536)), "a".repeat(120));
  assert.equal(runTitle("a".repeat(65_537)), null);
  assert.equal(runTitle("a".repeat(65_520) + " password=demo"), null);
});

test("channel titles survive AgentDO validation and distinguish bot credentials from ordinary text", () => {
  const digest = "a".repeat(64);
  for (const text of ["TaxApp-2026", "Check sha256:" + digest]) assert.equal(runTitle(text), text);
  assert.equal(runTitle("https://api.telegram.org/bot123456:" + digest + "/getMe"), null);
  for (const [channel, message, expected] of [
    ["slack", "<@U123|> Check <#C123|> billing", "Check billing"],
    ["slack", "Basic <@U123> plan", null],
    ["telegram", "@alice, please help", "please help"],
    ["telegram", "https://user:pass@alice.example", null],
  ] as const) {
    const title = runTitle(message, channel);
    assert.equal(title, expected);
    assert.equal(runTitle(title), title);
  }
});

test("URL redaction accepts colons in passwords and skips ordinary URLs", () => {
  assert.equal(redactSecretPatterns("https://user:p:a:ss@host/path"), "[redacted]");
  assert.equal(redactSecretPatterns("https://host:123/a@b"), "https://host:123/a@b");
  assert.equal(redactSecretPatterns("https://host" + ":".repeat(4096)), "https://host" + ":".repeat(4096));
});

test("v3 resource names, lifecycle and error vocabulary", () => {
  assert.equal(AGENT_PREFIX, "agent_");
  assert.equal(UNTITLED_AGENT, "Untitled agent");
  assert.equal(UNASSIGNED, "unassigned");
  assert.deepEqual(STATUS, { active: "active", waiting: "waiting", queued: "queued", idle: "idle", deleting: "deleting" });
  assert.equal(v3ErrorCode("definition_not_found"), "agent_not_found");
  assert.equal(v3ErrorCode("agent_not_found"), "session_not_found");
  assert.equal(v3ErrorCode("agent_busy"), "session_busy");
  assert.equal(v3ErrorCode("run_not_found"), "run_not_found");
  for (const stored of Object.keys(API_ERROR_CODES)) assert.equal(storedErrorCode(v3ErrorCode(stored)), stored);
  assert.equal(sessionStatus({ running: false, queued: false, waiting: false }), STATUS.idle);
  assert.equal(sessionStatus({ running: false, queued: true, waiting: false }), STATUS.queued);
  assert.equal(sessionStatus({ running: false, queued: true, waiting: true }), STATUS.waiting);
  assert.equal(sessionStatus({ running: true, queued: true, waiting: true }), STATUS.active);
  assert.equal(sessionStatus({ running: true, queued: false, waiting: true }), STATUS.active);
  const output = { agentId: "customer", error: { code: "definition_not_found" } };
  assert.deepEqual(project({ run: { agentId: "a", output }, groupBy: "errorCode", groups: [{ key: "agent_busy" }] }),
    { run: { sessionId: "a", output }, groupBy: "errorCode", groups: [{ key: v3ErrorCode("agent_busy") }] });
  assert.deepEqual(project({ usage: { agentMs: 20 }, totals: { agentTimeUsd: 0.001 } }),
    { usage: { activeMs: 20 }, totals: { activeTimeUsd: 0.001 } });
});

test("only a successful terminal handoff masks failure in v3", () => {
  const owner = { id: "a", agent: null, agentId: null, agentName: null, handoffTools: ["transfer"] };
  const call = { id: "c", name: "transfer", ok: true };
  const raw = { agentId: "a", id: "r", endedAt: 42, status: "failed", error: { code: "model_error" }, outcome: { id: "grade" } };
  for (const toolCalls of [[], [{ ...call, ok: false }], [call, { ...call, id: "d", name: "other" }]]) {
    const view = project({ ...raw, toolCalls }, owner);
    assert.equal(view.handedOff, false);
    assert.equal(view.status, "failed");
  }
  for (const code of ["spend_limit_exceeded", "outcome_grader_failed", "model_error"]) {
    const failed = project({ ...raw, error: { code }, toolCalls: [call] }, owner);
    assert.equal(failed.status, "failed");
    assert.equal(failed.handedOff, false);
    assert.deepEqual(failed.error, { code });
  }
  const receipts = new Map([["r", { tool: call.name, callId: call.id, at: 42 }]]);
  const view = project({ ...raw, toolCalls: [call] }, { ...owner, receipts });
  assert.equal(view.status, "completed");
  assert.equal(view.error, null);
  assert.deepEqual(view.handoff, { tool: "transfer", callId: "c", at: 42 });
  assert.deepEqual(view.outcome, raw.outcome);
  assert.equal(raw.status, "failed");
});

test("empty and non-JSON replies pass through without parsing", async () => {
  assert.equal((await projectResponse(new Response(null, { status: 204 }))).status, 204);
  assert.equal(await (await projectResponse(new Response("busy", { status: 503 }))).text(), "busy");
});

test("v2 and v3 share a tenant, durable sessions and run data", { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "v3-rest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startAgentWorker(dir, {
    name: "v3-rest",
    main: "fixtures/v3-rest-worker.ts",
    vars: {
      VAULT_SECRET: "v3-test-fixture", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODELS: "1",
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
    },
    ...agentBindings({ lineage: true, buckets: true, codemode: true }),
    workflows: [{ name: "v3-rest-delete", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;

  function client(token: string) {
    async function request(path: string, method = "GET", body?: unknown, headers?: Record<string, string>) {
      return fetch(origin + path, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    }
    async function api(...args: Parameters<typeof request>) {
      const res = await request(...args);
      const data = await res.json() as Record<string, any>;
      assert.ok(res.ok, `${args[1] ?? "GET"} ${args[0]}: ${res.status} ${data.error?.code}`);
      if (args[0].startsWith("/v3/") && (args[1] ?? "GET") === "GET") {
        assert.ok(data.scope && data.coverage, args[0]);
        assert.ok(data.nextCursor === null || typeof data.nextCursor === "string", args[0]);
      }
      return data;
    }
    async function rejects(status: number, code: string, ...args: Parameters<typeof request>) {
      const res = await request(...args);
      assert.equal(res.status, status, `${args[1] ?? "GET"} ${args[0]}`);
      assert.equal((await res.json() as { error: { code: string } }).error.code, code);
    }
    return { api, rejects, request };
  }
  async function tenant() {
    const init = await fetch(origin + "/__obs-test/init", { method: "POST" });
    assert.equal(init.status, 200);
    const { apiKey, tenantId } = await init.json() as { apiKey: string; tenantId: string };
    async function control(action: string) {
      const res = await fetch(origin + "/__v3-test", { method: "POST", body: JSON.stringify({ action, tenantId }) });
      assert.equal(res.status, 200);
      return await res.json() as Awaited<ReturnType<FixtureTenant["control"]>> & {
        apiKey?: string;
        runs?: Array<{ id: string; status: string }>;
      };
    }
    return { ...client(apiKey), control };
  }

  await t.test("uploads validate the batch and return pinned files for the same session", async () => {
    const { api, rejects, control } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "attachments", model: "mock/default", builtins: [] });
    const path = "/v3/sessions/attachments/files";
    const note = { name: "a.txt", text: "héllo" };
    for (const invalid of [
      ...["", ".", "..", "../a", "a/b", "a\\b", "a\n", "a\0", "é".repeat(128)].map(name => ({ name, text: "" })),
      ...["A===", "YR==", "YWJ=", "YW=J", "YQ", "YW-_"].map(base64 => ({ name: "bad", base64 })),
      { name: "missing" }, { ...note, base64: "YQ==" }, { name: "bad", base64: "YQ==!" },
      { ...note, text: "\ud800" }, { ...note, text: "\udfff" }, { ...note, contentType: "a/" + "b".repeat(254) },
      { ...note, contentType: "text/plain\r" },
    ]) await rejects(400, "invalid_attachments", path, "POST", { files: [note, invalid] });
    await rejects(413, "attachment_count", path, "POST", { files: Array(21).fill(note) });
    const large = await api(path, "POST", { files: [note, { name: "big", text: "é".repeat(2 ** 21) }] });
    assert.equal(large.files.length, 2);
    const scoped = client(session.sessionToken);
    const other = await api("/v3/sessions", "POST", { key: "other", workspace: { readOnlyPaths: ["uploads"] } });
    for (const ref of [other.key, other.id]) {
      await scoped.rejects(403, "forbidden", `/v3/sessions/${ref}/files`, "POST", { files: [note] });
    }
    await rejects(403, "workspace_read_only", "/v3/sessions/other/files", "POST", { files: [note] });
    const reader = await api("/v2/tokens", "POST", { name: "reader", scopes: ["agent:read"] });
    await client(reader.token).rejects(403, "forbidden", path, "POST", { files: [note] });
    const { files } = await scoped.api(path, "POST", { files: [note, { name: note.name, base64: "AP8=" }] });
    assert.equal(files.length, 2);
    assert.match(files[0].path, /^uploads\/[^/]+\/a\.txt$/);
    assert.notEqual(files[0].path, files[1].path);
    assert.equal(files[0].commit, files[1].commit);
    assert.equal(files[0].contentType, "text/plain");
    assert.equal(files[1].contentType, "application/octet-stream");
    assert.deepEqual(Object.keys(files[0]).sort(), ["commit", "contentType", "path"]);
    const { repoId } = await api(`/v2/agents/${session.id}/repo`, "PUT", {});
    const repoToken = await api(`/v2/repos/${repoId}/tokens`, "POST", { mode: "write", label: "upload" });
    await client(repoToken.token).rejects(403, "forbidden", path, "POST", { files: [note] });
    const read = (i: number) => api(`/v2/repos/${repoId}/files?at=${files[i].commit}&path=${encodeURIComponent(files[i].path)}`);
    assert.equal((await read(0)).content, note.text);
    assert.equal((await read(1)).base64, "AP8=");
    const run = await api("/v3/sessions/attachments/runs", "POST", { prompt: "Read these", files, wait: true });
    assert.equal(run.status, "completed");
    const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString("base64");
    const uploaded = await api(path, "POST", { files: [{ name: "bytes.bin", base64: binary }] });
    const [ref] = uploaded.files;
    const stored = await api(`/v2/repos/${repoId}/files?at=${ref.commit}&path=${encodeURIComponent(ref.path)}`);
    assert.equal(stored.base64, binary);
    await control("suspend");
    await rejects(403, "tenant_suspended", path, "POST", { files: [note] });
    await scoped.rejects(403, "tenant_suspended", path, "POST", { files: [note] });
  });

  await t.test("mixed Unicode crosses the Worker and lineage RPCs without widening a whole large file", async () => {
    const { api, rejects } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "mixed-width" });
    const path = `/v3/sessions/${session.id}/files`;
    const batch = (bytes: number) => ({ files: [{ name: "mixed.txt", text: "x".repeat(bytes) + "界" }] });
    const offset = 20 * 1024 * 1024;
    const { files: [ref] } = await api(path, "POST", batch(offset));
    const { repoId } = await api(`/v2/agents/${session.id}/repo`, "PUT", {});
    const query = new URLSearchParams({ at: ref.commit, path: ref.path, offset: String(offset - 1), limit: "4" });
    const read = await api(`/v2/repos/${repoId}/files?${query}`);
    assert.equal(read.size, offset + 3);
    assert.equal(read.content, "x界");
    // The HTTP JSON still fits. Both UTF-16 and UTF-8 base64 would overflow the RPC.
    await rejects(413, "request_too_large", path, "POST", batch(24 * 1024 * 1024));
    assert.equal((await api(`/v2/repos/${repoId}`)).commit, ref.commit);
  });

  await t.test("deletion during repository resolution wins before the write is dispatched", async () => {
    const { api, rejects, control } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "race-upload" });
    const path = `/v3/sessions/${session.id}/files`;
    const body = { files: [{ name: "note.txt", text: "test" }] };
    const { files: [first] } = await api(path, "POST", body);
    const { repoId } = await api(`/v2/agents/${session.id}/repo`, "PUT", {});
    await control(`delete-on-ensure:${session.id}`);
    await rejects(409, "session_deleting", path, "POST", body);
    assert.equal((await api(`/v2/repos/${repoId}`)).commit, first.commit);
  });

  await t.test("deletion stops uploads to an existing repository even with keepRepo", async () => {
    const { api, rejects, control } = await tenant();
    for (const keepRepo of [false, true]) {
      const session = await api("/v3/sessions", "POST", { key: "deleting-" + keepRepo });
      const path = `/v3/sessions/${session.id}/files`;
      const body = { files: [{ name: "note.txt", text: "test" }] };
      await api(path, "POST", body);
      await control(`deleting:${session.id}:${keepRepo}`);
      await rejects(409, "session_deleting", path, "POST", body);
    }
  });

  await t.test("console session writes and live v3 event streams", async () => {
    const { api, request, rejects, control } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "console", builtins: ["human"], model: "mock/default" });
    const path = "/v3/sessions/" + session.id;
    const secret = "console-test";
    const cookieFor = async (apiKey: string) => "cr_console=" + await sealConsoleSession({
      apiKey, accountId: "acct_member", exp: Date.now() + 60_000,
    }, secret);
    const cookie = await cookieFor((await control("add-member")).apiKey!);
    const reader = await cookieFor((await api("/v2/tokens", "POST", { name: "reader", scopes: ["agent:read"] })).token);
    const proxy = (route: string, body?: object, headers = {}) =>
      ingress.fetch(new Request(ORIGIN + "/console" + route, {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { cookie, ...(body && { origin: ORIGIN, "x-agent-runtime-console": "1" }), ...headers },
      }), {
        ...CAMELAI_INGRESS, CONSOLE_SESSION_SECRET: secret, ASSETS: { fetch: async () => new Response(null) },
        V2: { async fetch(req: Request) {
          const url = new URL(req.url);
          return fetch(origin + url.pathname + url.search, {
            method: req.method, headers: req.headers, body: req.body ? await req.text() : undefined,
            signal: AbortSignal.timeout(15_000),
          });
        } },
      });
    const post = async (route: string, body = {}) => {
      assert.equal((await proxy(route, body, { cookie: reader })).status, 403, route);
      const response = await proxy(route, body);
      const run = await response.json<Record<string, any>>();
      assert.ok(response.ok, route + " " + response.status + " " + run.error?.code);
      return run;
    };
    const reset = "/v3/sessions/reset-models";
    assert.equal((await post(reset, { ids: [session.id] })).skips[0].reason, "already_default");
    await client(session.sessionToken).rejects(403, "forbidden", reset, "POST", { modelDiffers: true });
    const other = await tenant();
    assert.deepEqual((await other.api(reset, "POST", { ids: [session.id] })).skips,
      [{ id: session.id, reason: "session_not_found" }]);
    const events = path + "/events";
    const accept = { accept: "text/event-stream" };
    await rejects(400, "invalid_request", events + "?after=-1", "GET", undefined, accept);
    await rejects(400, "invalid_request", events + "?after=latest", "GET", undefined, accept);
    // Browser EventSource sends the cookie and Accept without console mutation headers.
    const followSession = (sessionCookie: string) => proxy(events + "?follow=1", undefined, { ...accept, cookie: sessionCookie });
    assert.equal((await followSession("")).status, 401);
    const live = await followSession(cookie);
    assert.match(live.headers.get("content-type")!, /^text\/event-stream/);
    assert.equal(live.headers.get("x-accel-buffering"), "no");
    const stream = live.body!.getReader();
    const decoder = new TextDecoder();
    const read = async () => {
      const chunk = await stream.read();
      assert.ok(!chunk.done);
      return decoder.decode(chunk.value, { stream: true });
    };
    let text = await read();
    await control("event:" + session.id);
    const waiting = await post(path + "/messages", {
      prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true,
    });
    assert.equal(waiting.actor, undefined);
    while (!text.includes("event: input_required")) text += await read();
    await stream.cancel();
    assert.match(text, /id: \d+\nevent: session\.updated\ndata: .*"sessionId":"agt_fixture"/);
    assert.equal(waiting.status, "input_required");
    const edited = await api(path + "/config", "PATCH", { instructions: "Ask before deciding." });
    assert.equal(edited.state, STATUS.waiting);
    assert.equal(edited.instructions, "Ask before deciding.");
    // Queuing behind a paused run keeps cancellation deterministic, even on slow CI workers.
    for (const flat of [false, true]) {
      const run = await post(path + "/runs", { prompt: "next", supersedeInputs: false, wait: false });
      assert.equal(run.status, "queued");
      assert.equal(run.actor, undefined);
      const route = (flat ? "/v3" : path) + "/runs/" + run.id + "/cancel";
      if (flat) await until(() => request("/v3/runs/" + run.id), r => r.ok, "run indexed");
      const follow = await request(events + "?follow=1&runId=" + run.id, "GET", undefined, accept);
      assert.match(follow.headers.get("content-type")!, /^text\/event-stream/);
      assert.equal((await post(route)).status, "cancelled");
      const frames = await follow.text();
      assert.match(frames, /event: run_cancelled/);
      assert.ok(!frames.includes(waiting.id));
    }
    const answered = await post(path + "/inputs/" + waiting.inputs[0].id, { answer: "A", wait: true });
    assert.equal(answered.status, "completed");
    const direct = await request(events + "?after=0&schema=v2", "GET", undefined, accept);
    assert.match(await direct.text(), /event: session\.updated\ndata: .*"sessionId":"agt_fixture"/);
    const page = await api(events + "?runId=" + waiting.id);
    const after = page.events[0].seq;
    const resumed = await request(events + "?runId=" + waiting.id + "&after=" + after, "GET", undefined, { ...accept, "last-event-id": "" });
    const replay = await proxy(events + "?runId=" + waiting.id + "&after=999999&schema=v2", undefined,
      { ...accept, "last-event-id": String(after) });
    for (const response of [resumed, replay]) {
      const records = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      assert.deepEqual(records, page.events.slice(1));
    }

    const actor = "channel:email:Me+Help@example.org";
    const external = await api(path + "/messages", "POST", {
      prompt: 'Choose [CALL:ask_human {"question":"Continue?"}]', actor, wait: true,
    });
    assert.equal(external.status, "input_required");
    const input = path + "/inputs/" + external.inputs[0].id;
    const mismatch = await proxy(input, { answer: "yes", actor: "acct_member" });
    assert.equal(mismatch.status, 403);
    assert.equal((await mismatch.json<{ error: { code: string } }>()).error.code, "input_actor_mismatch");
    const resumedRun = await post(input, { answer: "yes", actor, wait: true });
    assert.equal(resumedRun.actor, actor);
    assert.equal(resumedRun.status, "completed");

    await control("remove-member");
    assert.equal((await followSession(cookie)).status, 401);
    assert.equal((await proxy(path + "/messages", { prompt: "denied" })).status, 401);
  });

  await t.test("session config patches merge by ID or key and never claim a new key", async () => {
    const { api, rejects, control } = await tenant();
    const path = "/v3/sessions/desk";
    await rejects(404, "session_not_found", path + "/config", "PATCH", { instructions: "missing" });
    await rejects(404, "session_not_found", path);
    const session = await api("/v3/sessions", "POST", { key: "desk", model: "mock/default", instructions: "Before" });
    const byId = "/v3/sessions/" + session.id + "/config";
    await client(session.sessionToken).rejects(403, "forbidden", byId, "PATCH", { instructions: "denied" });
    const server = { name: "desk", url: "https://help.example/mcp" };
    for (const patch of [{}, { instructions: 1 }, { systemPrompt: "a", instructions: "b" }, { tools: [{}] },
      { mcpServers: [{ ...server, vaultOAuth: {} }] }, { egressSecrets: [] }, { model: "mock/default" }, { key: "new" }]) {
      await rejects(400, "invalid_request", byId, "PATCH", patch);
    }
    const tool = { name: "lookup", client: true, background: true, description: "Find a ticket", parameters: { type: "object" } };
    const changed = await api(byId, "PATCH", { tools: [tool], builtins: ["human"] });
    assert.equal(changed.instructions, "Before");
    assert.equal(changed.key, "desk");
    const value = "fixture";
    const saved = await api(path + "/config", "PATCH", {
      systemPrompt: "After", mcpServers: [{ ...server, headers: { Authorization: value } }],
    });
    assert.ok(!JSON.stringify(saved).includes(value));
    assert.ok(!("sessionToken" in saved));
    assert.ok(saved.mcpServers[0].headers.Authorization === "***");
    await api(byId, "PATCH", { mcpServers: saved.mcpServers });
    assert.equal((await control("session-header:" + session.id)).restored, true);
    await rejects(400, "redacted_value_unmatched", byId, "PATCH", {
      mcpServers: [{ ...saved.mcpServers[0], url: "https://other.example/mcp" }],
    });
    const current = await api(path);
    assert.equal(current.id, session.id);
    assert.equal(current.instructions, "After");
    assert.deepEqual(current.builtins, ["human"]);
    assert.deepEqual(current.tools, [tool]);
    assert.deepEqual(current.mcpServers, saved.mcpServers);
    const limited = await api(byId, "PATCH", { builtinTools: ["ask_human"], skills: ["triage"], approvalRequired: ["lookup"] });
    assert.deepEqual(limited.builtinTools, ["ask_human"]);
    assert.deepEqual(limited.skills, ["triage"]);
    assert.deepEqual(limited.approvalRequired, ["lookup"]);
    const disabled = await api(byId, "PATCH", { builtinTools: [] });
    assert.deepEqual(disabled.builtinTools, []);
    await api(byId, "PATCH", { tools: [], mcpServers: [], builtinTools: null, builtins: [], skills: [], approvalRequired: [] });
    const cleared = await api(path);
    assert.deepEqual(cleared.tools, []);
    assert.deepEqual(cleared.mcpServers, []);
    assert.ok(!("builtinTools" in cleared));
    assert.deepEqual(cleared.builtins, []);
    assert.deepEqual(cleared.skills, []);
    assert.deepEqual(cleared.approvalRequired, []);
    assert.equal(cleared.instructions, "After");
  });

  await t.test("literal masks in tool data survive creation and replacement", async () => {
    const { api } = await tenant();
    const tool = (value: string) => ({
      name: "format", client: true, description: "***",
      parameters: { type: "object", properties: { separator: { type: "string", default: value } } },
    });
    await api("/v2/agents/format", "PUT", { tools: [tool("***")] });
    const path = "/v3/sessions/format";
    assert.deepEqual((await api(path)).tools, [tool("***")]);
    for (const value of [",", "***"]) {
      const tools = [tool(value)];
      await api(path + "/config", "PATCH", { tools });
      assert.deepEqual((await api(path)).tools, tools);
    }
  });

  await t.test("masked webhook headers and URLs survive list edits and cannot move to another tool or host", async () => {
    const { api, rejects, control } = await tenant();
    const { id } = await api("/v3/sessions", "POST", { key: "hooks", tools: [
      { name: "notify", url: "https://help.example/notify?api_key=fixture", headers: { "X-Signature": "fixture" } },
    ] });
    const path = "/v3/sessions/" + id;
    const [masked] = (await api(path)).tools;
    assert.ok(masked.headers["X-Signature"] === "***" && masked.url === "https://help.example/notify?api_key=***");
    const tools = [{ name: "next", client: true }, { ...masked, description: "Updated" }];
    const result = await api(path + "/config", "PATCH", { tools });
    assert.ok(!JSON.stringify(result.tools).includes("fixture"));
    assert.equal((await control("tool-secrets:" + id)).restored, true);
    for (const bad of [{ ...masked, name: "other" }, { ...masked, url: "https://other.example/notify" },
      { name: "notify", url: "https://help.example/changed?api_key=***" }]) {
      await rejects(400, "redacted_value_unmatched", path + "/config", "PATCH", { tools: [bad] });
      assert.equal((await control("tool-secrets:" + id)).restored, true);
    }
  });

  await t.test("the opt-in SDK and the default SDK address the same history", async () => {
    const init = await fetch(origin + "/__obs-test/init", { method: "POST" });
    assert.equal(init.status, 200);
    const options = { baseUrl: origin, apiKey: (await init.json() as { apiKey: string }).apiKey };
    const v3 = new CamelRunV3(options);
    const v2 = new CamelRun(options);
    t.after(() => v2.close());
    const agent = await v3.agents.create({ slug: "desk", model: "mock/default", builtins: [] });
    const session = await v3.sessions.create({ key: "ticket", agent: agent.id });
    assert.equal(session.agent, agent.slug);
    assert.equal(session.agentId, agent.id);
    assert.equal(session.agentName, agent.name);
    assert.equal(session.state, "idle");
    const handle = await v2.agents.get(session.key);
    assert.equal(handle.id, session.id);
    const run = await v3.runs.start(session.id, { prompt: "Hello", wait: true });
    assert.equal(run.sessionId, handle.id);
    assert.equal(run.agent, agent.slug);
    assert.equal(run.agentId, agent.id);
    assert.equal(run.agentName, agent.name);
    const detail = await v3.runs.getForSession(session.id, run.id, { include: "responses" });
    assert.equal(typeof detail.totals?.activeTimeUsd, "number");
    const indexed = await until(() => v3.runs.list({ agentId: agent.id }),
      page => page.runs.some(row => row.id === run.id && row.status === "completed"), "SDK indexed run");
    assert.equal(indexed.runs[0].runId, run.id);
    assert.equal(detail.title, "Hello");
    assert.equal(indexed.runs[0].title, detail.title);
    assert.equal(indexed.runs[0].activeMs, run.usage.activeMs);
    assert.equal((await v3.runs.listForSession(session.id)).runs[0].runId, run.id);
    assert.equal(run.status, "completed");
    const history = await v3.sessions.history(session.key);
    const updated = await v3.sessions.updateConfig(session.id, {
      instructions: "Keep replies short.",
      mcpServers: [{ name: "help", url: "https://help.example/mcp", denyTools: ["delete"] }],
    });
    assert.deepEqual(updated.mcpServers, [{ name: "help", url: "https://help.example/mcp", denyTools: ["delete"] }]);
    assert.equal(updated.key, session.key);
    assert.equal(updated.agentId, agent.id);
    assert.equal(updated.instructions, "Keep replies short.");
    assert.deepEqual((await v3.sessions.history(session.key)).messages, history.messages);
    assert.deepEqual(history.messages, await handle.history());
    assert.ok(history.messages.length > 0);
    assert.ok((await v3.sessions.events(session.id, { runId: run.id })).events.length > 0);
  });

  await t.test("duplicate acknowledgments and stale reports keep one receipt and the v2 error", async () => {
    const { api, control } = await tenant();
    await api("/v3/sessions", "POST", { key: "desk", handoffTools: ["transfer"] });
    await control("replay-handoff");
    const { runs } = await api("/v3/runs?status=completed&handedOff=true");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].handoff.callId, "call_1");
    assert.equal(runs[0].error, null);
    assert.equal(runs[0].errorCode, null);
    assert.equal((await api("/v3/runs?status=failed")).runs.length, 0);
    const { counts } = await api("/v3/runs/summary?handedOff=true");
    assert.equal(counts.matchedRuns, 1);
    assert.equal(counts.failedRuns, 0);
    const original = (await api("/v2/runs?status=failed")).runs[0];
    assert.equal(original.status, "failed");
    assert.equal(original.errorCode, "model_error");
    assert.ok(!("handoff" in original));
  });

  await t.test("approval summaries survive run, event and pending input reads", async () => {
    const { api, rejects } = await tenant();
    const tool = {
      name: "refund", requiresApproval: true, url: "https://example.org/refund",
      parameters: { type: "object", properties: { amount: { type: "string" }, summary: { type: "string" } } },
    };
    for (const approvalSummary of [42, null, "x".repeat(501), "a\nb", "a\rb", "a\u2028b", "\x1b[31m", "a\x00b", "$\u202e240"]) {
      await rejects(400, "invalid_request", "/v3/agents", "POST", { slug: "bad", tools: [{ ...tool, approvalSummary }] });
      await rejects(400, "invalid_request", "/v3/sessions", "POST", { tools: [{ ...tool, approvalSummary }] });
    }
    const cases = [
      ["  ${{amount}} refund  ", "$240.00 refund"], ["{{summary}}", "Refund order #51302"],
      [undefined, undefined], ["Anonymous summary", "Anonymous summary"], ["  ", undefined], ["{{missing}}", undefined],
      ["{{summary}}" + "x".repeat(489), undefined],
    ] as const;
    for (const [i, [approvalSummary, expected]] of cases.entries()) {
      const key = "approval-" + i;
      await api("/v3/sessions", "POST", { key, model: "mock/default", tools: [{ ...tool, approvalSummary }] });
      const path = "/v3/sessions/" + key;
      const args = { amount: "240.00", summary: " Refund\n\torder #51302 " };
      const actor = ["Acme Corp", "  acct  42  ", "Clara\u202e Moss"][i];
      const run = await api(path + "/runs", "POST", { actor, prompt: `Refund [CALL:refund ${JSON.stringify(args)}]`, wait: true });
      assert.equal(run.status, "input_required");
      const events = (await api(path + "/events?runId=" + run.id)).events;
      const event = events.find((e: { type: string }) => e.type === "input_required").data;
      for (const input of [run.inputs[0], event, event.input, (await api(path)).lastRun.inputs[0],
        (await api(path + "/runs/" + run.id)).inputs[0], (await api(path + "/inputs")).runs[0].inputs[0],
        (await api("/v2/agents/" + key + "/inputs")).runs[0].inputs[0]]) {
        assert.equal(input.kind, "approval");
        assert.deepEqual(input.prompt, { tool: "refund", args, message: "Approve execution of tool 'refund'?",
          ...(i < 2 && { person: { id: actor } }),
          ...(expected && { summary: expected }) });
      }
    }
  });

  await t.test("after wake a newer queued speaker cannot take the active approval", async () => {
    const { api, control } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "waking", model: "mock/default", builtins: ["human"] });
    const path = "/v3/sessions/waking";
    const active = await api(path + "/runs", "POST", {
      actor: "first", prompt: 'Choose [CALL:ask_human {"question":"Continue?"}]', wait: true,
    });
    assert.equal(active.status, "input_required");
    const queued = await api(path + "/runs", "POST", { actor: "second", prompt: "Later", wait: false });
    assert.equal(queued.status, "queued");
    await control("wake-approval:" + session.id);
    const run = await api(path + "/runs/" + active.id);
    assert.deepEqual(run.inputs.find((i: { id: string }) => i.id === "inp_wake").prompt.person, { id: "first" });
    assert.equal((await api(path + "/runs/" + queued.id)).status, "queued");
  });

  await t.test("a tagged success cannot hide a subsequent grader failure", async () => {
    const { api, control } = await tenant();
    const s = await api("/v3/sessions", "POST", { key: "graded", builtins: ["human"], handoffTools: ["ask_human"] });
    const path = "/v3/sessions/graded";
    const paused = await api(path + "/runs", "POST", { prompt: 'Choose [CALL:ask_human {"question":"OK?"}]', wait: true });
    await control("grader-error:" + s.id);
    const run = await api(path + "/inputs/" + paused.inputs[0].id, "POST", { answer: "yes", wait: true });
    assert.equal(run.toolCalls.at(-1).ok, true);
    assert.equal(run.status, "failed");
    assert.equal(run.error.code, "outcome_grader_failed");
    assert.equal(run.handedOff, false);
    const page = await until(() => api("/v3/runs?status=failed"), p => p.runs.length === 1, "graded failure");
    assert.equal(page.runs[0].handedOff, false);
    assert.equal((await api("/v3/runs?handedOff=true")).runs.length, 0);
    assert.equal((await api(path)).handedOff, false);
  });

  await t.test("handoff requires an acknowledged terminating tool and follows the session snapshot", async () => {
    const { api, rejects } = await tenant();
    for (const handoffTools of ["ask_human", [null], [" "], ["a", "a"]]) {
      await rejects(400, "invalid_request", "/v3/agents", "POST", { slug: "desk", handoffTools });
    }
    const handoffTools = ["transfer", "ask_human"];
    const agent = await api("/v3/agents", "POST", { slug: "desk", builtins: ["human"], handoffTools });
    assert.deepEqual(agent.config.handoffTools, handoffTools);
    assert.ok(!("handoffTools" in (await api("/v2/definitions/desk")).config));
    const s = await api("/v3/sessions", "POST", { key: "ticket", agent: "desk" });
    await api("/v3/agents/desk", "PATCH", { handoffTools: [] });
    const path = "/v3/sessions/ticket";
    const prompt = 'Choose [CALL:ask_human {"question":"OK?"}]';
    const actor = "customer-2073";
    const waiting = await api(path + "/messages", "POST", { prompt, actor, wait: true });
    assert.equal(waiting.handedOff, false);
    const run = await api(path + "/inputs/" + waiting.inputs[0].id, "POST", { actor, answer: "yes", wait: true });
    assert.equal(run.handedOff, true);
    assert.deepEqual(run.handoff, { tool: "ask_human", callId: run.toolCalls.at(-1).id, at: run.endedAt });
    const detail = await api("/v3/runs/" + run.id);
    assert.deepEqual(detail.handoff, run.handoff);
    assert.equal(detail.title, prompt);
    assert.ok(!("handedOff" in await api("/v2/agents/ticket/runs/" + run.id)));
    const list = "/v3/runs?handedOff=true";
    const page = await until(() => api(list), p => p.runs.length === 1, "handoff indexed");
    assert.equal(page.scope.filters.handedOff, true);
    assert.equal(page.runs[0].title, prompt);
    assert.equal(page.runs[0].actor, actor);
    assert.equal(page.runs[0].personId, actor);
    const grouped = await api("/v3/runs/summary?handedOff=true&groupBy=personId");
    assert.equal(grouped.scope.filters.handedOff, true);
    assert.equal(grouped.scope.groupBy, "personId");
    assert.equal(grouped.counts.matchedRuns, 1);
    assert.deepEqual(page.runs[0].handoff, run.handoff);
    assert.equal(page.runs[0].handedOff, true);
    assert.equal((await api(path)).handedOff, true);
    assert.equal((await api("/v3/sessions")).sessions[0].handedOff, true);
    assert.equal((await api("/v3/runs?handedOff=false")).runs.length, 0);
    await rejects(400, "invalid_request", "/v3/runs?handedOff=no");
    assert.ok(!("handedOff" in (await api("/v2/runs")).runs[0]));
    const next = { prompt: "plain", wait: true, idempotencyKey: "next" };
    const plain = await api(path + "/runs", "POST", next);
    assert.equal(plain.handedOff, false);
    assert.equal((await api(path + "/runs", "POST", next)).id, plain.id);
    await until(() => api(path), row => row.handedOff === false, "latest run resets handoff");
    assert.deepEqual((await api(list)).runs.map((r: { id: string }) => r.id), [run.id]);
    assert.deepEqual((await api("/v3/sessions", "POST", { key: "later", agent: s.agent })).handoffTools, []);
  });

  await t.test("slug and opaque ID name the same agent, and edits affect only future sessions", async () => {
    const { api, rejects } = await tenant();
    await rejects(400, "invalid_request", "/v3/agents", "POST", { slug: " support " });
    const first = await api("/v3/agents", "POST", {
      slug: "support", name: "Support", instructions: "one", model: "mock/default",
    });
    assert.ok(first.id.startsWith(AGENT_PREFIX));
    assert.equal(first.slug, "support");
    assert.equal(first.name, "Support");
    await rejects(412, v3ErrorCode("definition_exists"), "/v3/agents", "POST", { slug: first.slug });
    await rejects(400, "invalid_request", "/v3/agents/support", "PATCH", { slug: "changed" });
    assert.equal((await api("/v3/agents/support")).id, first.id);
    assert.equal((await api(`/v3/agents/${first.id}`)).config.instructions, "one");
    const session = await api("/v3/sessions", "POST", { key: "customer", agent: first.id });
    assert.match(session.id, /^agt_/);
    assert.equal(session.agent, first.slug);
    assert.equal(session.agentId, first.id);
    assert.equal(session.agentName, first.name);
    assert.equal(session.agentRevision, first.updatedAt);
    assert.equal(session.state, STATUS.idle);
    assert.equal("agentToken" in session, false);
    const beforeRename = await api("/v2/definitions/support");
    const renamed = await api(`/v3/agents/${first.id}`, "PATCH", { name: "Help desk" });
    assert.deepEqual(await api("/v2/definitions/support"), beforeRename);
    assert.equal(renamed.updatedAt, first.updatedAt);
    assert.equal(renamed.slug, first.slug);
    assert.equal(renamed.id, first.id);
    assert.equal(renamed.name, "Help desk");
    assert.equal(renamed.config.instructions, "one");
    const replaced = await api("/v3/agents/support", "PUT", { instructions: "two", name: "Help desk" });
    assert.equal(replaced.id, first.id);
    assert.equal(replaced.config.model, undefined);
    const original = await api("/v3/sessions/customer");
    assert.equal(original.agentId, first.id);
    assert.equal(original.agent, first.slug);
    assert.equal(original.agentName, renamed.name);
    assert.equal((await api("/v3/sessions?agent=support")).sessions[0].agentName, renamed.name);
    assert.equal(original.state, STATUS.idle);
    assert.equal(original.status, "idle");
    assert.equal(original.agentRevision, first.updatedAt);
    assert.equal(original.instructions, "one");
    assert.equal("definition" in original, false);
    const next = await api("/v3/sessions", "POST", { key: "second", agent: first.slug });
    assert.equal((await api(`/v3/sessions/${next.id}`)).instructions, "two");
    for (const ref of [first.id, first.slug]) {
      assert.deepEqual((await api(`/v3/sessions?agent=${ref}`)).sessions.map((s: { id: string }) => s.id).sort(),
        [session.id, next.id].sort());
    }

    const v2 = await api("/v2/definitions/support");
    assert.deepEqual(Object.keys(v2).sort(), ["config", "createdAt", "slug", "updatedAt"]);
    assert.deepEqual(v2.config, { instructions: "two" });
    assert.equal((await api("/v2/agents/customer")).definition, first.slug);
    await api(`/v3/agents/${first.id}`, "DELETE");
    await rejects(404, v3ErrorCode("definition_not_found"), `/v3/agents/${first.id}`);
    await rejects(404, v3ErrorCode("definition_not_found"), "/v3/sessions", "POST", { agent: first.slug });
    const fresh = await api("/v3/agents", "POST", { slug: first.slug, name: "New support" });
    assert.notEqual(fresh.id, first.id);
    assert.deepEqual((await api("/v3/sessions?agent=support")).sessions, []);
    assert.equal((await api(`/v3/sessions?agent=${first.id}`)).sessions.length, 2);
    assert.equal((await api("/v3/sessions/customer")).agentId, first.id);
    const fork = await api("/v2/agents/customer/fork", "POST", { key: "fork-after-replacement", forkRepo: false });
    const child = await api(`/v3/sessions/${fork.id}`);
    assert.equal(child.kind, "system");
    assert.notEqual(child.agentId, fresh.id);
    await rejects(404, v3ErrorCode("agent_not_found"), "/v3/sessions/absent");
    await rejects(404, "agent_not_found", "/v2/agents/absent");
    await rejects(404, "definition_not_found", "/v2/agents/missing", "PUT", { definition: "absent" });
  });

  await t.test("secretsFrom restores redacted agent defaults by slug or ID within the tenant", async () => {
    const { api, request, rejects, control } = await tenant();
    const server = { name: "crm", url: "https://crm.example/mcp", headers: { Authorization: "fixture" } };
    const tool = { name: "notify", url: "https://help.example/notify", headers: { "X-Signature": "fixture" } };
    const source = await api("/v3/agents", "POST", { slug: "source", mcpServers: [server], tools: [tool] });
    const { config } = await api("/v3/agents/source");
    assert.ok(!JSON.stringify(config).includes("fixture"));
    const path = "/v3/agents/legacy";
    for (const body of [{ secretsFrom: "source" }, { config: { secretsFrom: "source" } }]) {
      await rejects(400, "invalid_request", "/v3/agents", "POST", { slug: "legacy", ...body });
    }
    const copy = await api("/v3/agents?secretsFrom=source", "POST", { slug: "legacy", config });
    assert.deepEqual(copy.config, config);
    assert.equal((await control("headers")).restored, true);
    for (const method of ["PUT", "PATCH"]) {
      await api(path, "PUT", { instructions: "empty" });
      const saved = await api(path + "?secretsFrom=" + source.id, method, config);
      assert.ok(!JSON.stringify(saved).includes("fixture"));
      assert.equal((await control("headers")).restored, true);
    }
    const missing = await request(path + "?secretsFrom=absent", "PUT", config);
    assert.equal(missing.status, 404);
    const { error } = await missing.json() as { error: { code: string; message: string } };
    assert.equal(error.code, "agent_not_found");
    assert.match(error.message, /Agent 'absent' .*secretsFrom/);
    const other = await tenant();
    await other.rejects(404, "agent_not_found", "/v3/agents?secretsFrom=" + source.id, "POST", { slug: "copy", config });
    for (const edit of [{ name: "other" }, { url: "https://other.example/mcp" }]) {
      await rejects(400, "redacted_value_unmatched", "/v3/agents?secretsFrom=source", "POST", {
        slug: "copy", mcpServers: [{ ...config.mcpServers[0], ...edit }],
      });
    }
    await rejects(400, "invalid_request", path, "PATCH", { secretsFrom: "source" });
    await rejects(400, "invalid_request", path, "PUT", { config: { secretsFrom: "source" } });
    assert.equal("secretsFrom" in (await api(path)).config, false);
    const session = await api("/v3/sessions", "POST", { key: "limited", model: "mock/default" });
    await client(session.sessionToken).rejects(403, "forbidden", "/v3/agents?secretsFrom=source", "POST", { slug: "copy", config });
    const scoped = await api("/v2/tokens", "POST", { name: "limited", scopes: ["agent:*"] });
    await client(scoped.token).rejects(403, "forbidden", path + "?secretsFrom=source", "PATCH", config);
  });

  await t.test("v2-created definitions acquire an ID stable across writes and distinct after v2 deletion", async () => {
    const { api, control } = await tenant();
    const path = "/v2/definitions/legacy";
    const server = { name: "help", url: "https://help.example/mcp", headers: { Authorization: "fixture" } };
    const tool = { name: "notify", url: "https://help.example/notify", headers: { "X-Signature": "fixture" } };
    await api(path, "PUT", { instructions: "one", mcpServers: [server], tools: [tool] });
    await api("/v2/agents/old", "PUT", { definition: "legacy" });
    const before = await api(path);
    const first = await api("/v3/agents/legacy");
    assert.ok(first.id.startsWith(AGENT_PREFIX));
    assert.equal(first.config.mcpServers[0].headers.Authorization, "***");
    assert.deepEqual(await api(path), before);
    assert.equal(first.config.tools[0].headers["X-Signature"], "***");
    await api("/v3/agents/legacy", "PATCH", { ...first.config, instructions: "edited" });
    assert.equal((await control("headers")).restored, true);
    await api(path, "PUT", { instructions: "two" });
    assert.equal((await api("/v3/agents")).agents[0].id, first.id);
    await api(path, "DELETE");
    await api(path, "PUT", { instructions: "three" });
    assert.notEqual((await api("/v3/agents/legacy")).id, first.id);
    assert.equal((await api("/v3/sessions/old")).agentId, first.id);
    assert.deepEqual((await api("/v3/sessions?agent=legacy")).sessions, []);
  });

  await t.test("inline retries reuse one private agent and do not create a v2 definition", async () => {
    const { api, rejects, request } = await tenant();
    await rejects(404, "repo_not_found", "/v3/sessions", "POST", { repoId: "missing" });
    assert.deepEqual((await api("/v3/agents")).agents, []);
    const create = () => api("/v3/sessions", "POST", { instructions: "private" }, { "Idempotency-Key": "request-7" });
    const first = await create();
    assert.equal(first.agentName, UNTITLED_AGENT);
    assert.equal(first.state, STATUS.idle);
    assert.ok(first.agentId.startsWith(AGENT_PREFIX));
    const retry = await create();
    assert.equal(retry.id, first.id);
    assert.equal(retry.agent, first.agent);
    assert.equal(retry.agentId, first.agentId);
    assert.equal(retry.agentName, first.agentName);
    assert.equal(retry.state, STATUS.idle);
    assert.equal("sessionToken" in retry, false);
    assert.equal("requestHash" in retry, false);
    await rejects(409, "idempotency_conflict", "/v3/sessions", "POST", { instructions: "different" }, { "Idempotency-Key": "request-7" });
    assert.equal((await api("/v3/sessions")).sessions.length, 1);
    const { agents } = await api("/v3/agents");
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, first.agentId);
    assert.equal(agents[0].slug, first.agent);
    assert.equal(agents[0].config.instructions, "private");
    const path = `/v3/agents/${first.agentId}`;
    await api(path, "PATCH", { name: "Now named" });
    assert.equal((await api(path)).name, "Now named");
    const hidden = `/v2/definitions/${first.agent}`;
    await rejects(404, "not_found", hidden);
    await rejects(412, "definition_exists", hidden, "PUT", { instructions: "replace" });
    await rejects(404, "not_found", hidden, "DELETE");
    assert.equal((await api(path)).config.instructions, "private");
    const keyed = () => request("/v3/sessions", "POST", { key: "keyed", instructions: "private" });
    const responses = await Promise.all([keyed(), keyed()]);
    assert.equal(responses.filter(r => r.status === 201).length, 1);
    const [second, concurrent] = await Promise.all(responses.map(async response => {
      if (response.status === 409) {
        assert.equal((await response.json() as any).error.code, "session_creation_pending");
        response = await keyed();
      }
      assert.ok(response.ok);
      return await response.json() as Record<string, any>;
    }));
    assert.notEqual(second.agentId, first.agentId);
    assert.equal(concurrent.id, second.id);
    assert.equal(concurrent.agentId, second.agentId);
    assert.equal((await api("/v3/agents")).agents.length, 2);
    assert.deepEqual((await api("/v2/definitions")).definitions, []);
  });

  await t.test("a retry cannot acknowledge an uninitialized session that fails validation", async () => {
    const { api, request, rejects, control } = await tenant();
    const body = { key: "delayed", historyStores: ["hist_delayed"] };
    const first = request("/v3/sessions", "POST", body);
    try {
      await until(() => control("poll"), state => state.waiting, "history lookup after session claim");
      assert.deepEqual((await api("/v3/agents")).agents, []);
      assert.deepEqual((await api("/v3/sessions")).sessions, []);
      await rejects(409, "session_creation_pending", "/v3/sessions/delayed");
      const second = await request("/v3/sessions", "POST", body);
      assert.equal(second.status, 409);
      assert.equal(second.headers.get("retry-after"), "1");
      const { error } = await second.json() as any;
      assert.equal(error.code, "session_creation_pending");
      assert.equal(error.retryAfterSeconds, 1);
    } finally {
      await control("release");
    }
    const result = await first;
    assert.equal(result.status, 404);
    assert.equal((await result.json() as any).error.code, "history_store_not_found");
    await rejects(404, v3ErrorCode("agent_not_found"), "/v3/sessions/delayed");
    assert.deepEqual((await api("/v3/agents")).agents, []);
    assert.equal((await api("/v3/sessions", "POST", { key: body.key })).created, true);
    assert.equal((await api("/v3/agents")).agents.length, 1);
  });

  await t.test("provider opening failure releases the claim, private parent and initial run slot", async () => {
    const { api, control, rejects } = await tenant();
    const body = { key: "retry-provider", prompt: "hello", wait: true };
    await control("break-provider");
    await rejects(500, "vault_key_missing", "/v3/sessions", "POST", body);
    assert.deepEqual((await control("poll")).counts, { sessions: 0, agents: 0, leases: 0 });
    await control("restore-provider");
    const session = await api("/v3/sessions", "POST", body);
    assert.equal(session.created, true);
    assert.equal(session.run.status, "completed");
    assert.equal((await api("/v3/agents")).agents[0].id, session.agentId);
    assert.equal((await api("/v3/sessions", "POST", body)).id, session.id);
  });

  await t.test("a lost preparation reply leaves a reclaimable claim without replaying the prompt", async () => {
    const { api, control, rejects } = await tenant();
    const body = { key: "lost-prep", prompt: "run once", wait: true };
    await rejects(503, "updating", "/v3/sessions", "POST", body);
    const { claim, counts } = await control("poll");
    assert.ok(claim?.pending);
    assert.deepEqual(counts, { sessions: 1, agents: 1, leases: 1 });
    await rejects(409, "session_creation_pending", "/v2/agents/lost-prep", "PUT", { instructions: "v2" });
    await rejects(409, "session_creation_pending", "/v3/sessions", "POST", body);
    await control("expire");
    const retry = await api("/v3/sessions", "POST", body);
    assert.equal(retry.created, true);
    assert.notEqual(retry.id, claim.id);
    assert.equal(retry.run.status, "completed");
    assert.equal((await api("/v3/sessions", "POST", body)).id, retry.id);
    assert.equal((await api("/v3/sessions/lost-prep/runs")).runs.length, 1);
    assert.deepEqual((await control("poll")).counts, { sessions: 1, agents: 1, leases: 0 });
  });

  await t.test("v2 initialization and abandonment cannot both win", async () => {
    const { control } = await tenant();
    assert.deepEqual(await control("legacy-race"), { during: false, late: "session_creation_pending" });
  });

  await t.test("expiry preserves a promptless v2 PUT accepted by an older tenant", async () => {
    const { api, control, rejects } = await tenant();
    const body = { key: "lost-prep" };
    await rejects(503, "updating", "/v3/sessions", "POST", body);
    const { claim } = await control("legacy-put");
    const saved = await api("/v2/agents/lost-prep", "PUT", { instructions: "keep me" });
    assert.equal(saved.id, claim?.id);
    assert.ok(saved.agentToken);
    await control("legacy-expire");
    await rejects(409, "session_creation_pending", "/v3/sessions", "POST", body);
    const view = await client(saved.agentToken).api("/v2/agents/lost-prep");
    assert.equal(view.id, saved.id);
    assert.equal(view.instructions, "keep me");
  });

  for (const [key, failure] of [["interrupted", "completion RPC"], ["lost-init", "init reply"]] as const) {
    await t.test(`a lost ${failure} recovers the session and its one prompt after eviction`, async () => {
      const { api, control, rejects } = await tenant();
      const { store } = await api("/v2/history-stores", "POST", { name: "Session history" });
      const body = { key, prompt: "run once", model: "mock/default", wait: true, historyStores: [store.id] };
      if (key === "interrupted") await control("drop-completion");
      await rejects(503, "updating", "/v3/sessions", "POST", body);
      const { claim, runs } = await control("restart");
      assert.ok(claim?.pending);
      assert.equal(runs?.length, 1);
      assert.equal(runs![0].status, "completed");
      // Recovery must use the durable receipt even if the completion RPC is still down.
      await control("expire");
      const retry = await api("/v3/sessions", "POST", body);
      assert.equal(retry.created, false);
      assert.equal(retry.id, claim.id);
      assert.equal(retry.agentId, claim.agentId);
      assert.equal("sessionToken" in retry, false);
      assert.equal((await control("poll")).claim?.pending, null);
      assert.equal((await api("/v3/agents")).agents.length, 1);
      assert.equal((await api("/v3/sessions")).sessions.length, 1);
      const members = await api(`/v2/history-stores/${store.id}/agents`);
      assert.deepEqual(members.agents.map((m: { agentId: string }) => m.agentId), [claim.id]);
      const page = await api(`/v3/sessions/${key}/runs`);
      assert.deepEqual(page.runs.map((r: { id: string }) => r.id), [runs![0].id]);
      await rejects(409, "idempotency_conflict", "/v3/sessions", "POST", { ...body, prompt: "different" });
    });
  }

  await t.test("filtering by an error returned from the summary selects the original run", async () => {
    const { api, control, rejects } = await tenant();
    await control("seed");
    const { groups } = await api("/v3/runs/summary?groupBy=errorCode");
    assert.equal(groups.length, 5);
    for (const { key } of groups) {
      const { runs } = await api("/v3/runs?errorCode=" + key);
      assert.equal(runs.length, 1, key);
      assert.equal(runs[0].runId, "run_" + storedErrorCode(key));
      assert.equal(runs[0].id, runs[0].runId);
      assert.equal(runs[0].title, null);
      assert.equal((await api("/v3/runs/" + runs[0].id)).errorCode, key);
      assert.equal(runs[0].errorCode, key);
      assert.equal(runs[0].agent, storedErrorCode(key) === "agent_not_found" ? "retired" : null);
      assert.equal(runs[0].agentId, null);
      assert.equal(runs[0].agentName, null);
    }
    await rejects(400, "invalid_request", "/v3/runs?definitionSlug=old");
  });

  await t.test("an indexed run missing from a live session falls back only for tenant readers", async () => {
    const { api, control } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "lag", model: "mock/default" });
    await control("lag");
    for (const path of ["/v3/runs/run_lag", "/v3/runs/run_lag/calls"]) {
      const result = await api(path);
      assert.equal(result.indexedOnly, true);
      assert.deepEqual(result.scope, { resource: path.replace("run_lag", ":runId"), filters: { runId: "run_lag" } });
      assert.equal(result.coverage.source, "runs_index");
      assert.equal(result.coverage.truncated, true);
      assert.equal(result.nextCursor, null);
      assert.equal(result.sessionId, session.id);
      assert.equal(result.agentId, session.agentId);
      await client(session.sessionToken).rejects(404, "run_not_found", path);
    }
  });

  await t.test("copied pairing JSON is untitled in both the tenant index and session", async () => {
    const { api } = await tenant();
    await api("/v3/sessions", "POST", { key: "pairing", model: "mock/default" });
    const path = "/v3/sessions/pairing/runs";
    const run = await api(path, "POST", { prompt: JSON.stringify({ pairingCode: "0123456789abcdef01" }), wait: true });
    const page = await until(() => api("/v3/runs"), p => p.runs.length === 1, "pairing run indexed");
    assert.equal(page.runs[0].title, null);
    assert.equal((await api(path)).runs[0].title, null);
    assert.equal((await api("/v3/runs/" + run.id)).title, null);
  });

  await t.test("history opt-out keeps titles out of local and tenant rows", async () => {
    const { api } = await tenant();
    await api("/v3/sessions", "POST", { key: "private", model: "mock/default", history: { enabled: false } });
    const path = "/v3/sessions/private/runs";
    const run = await api(path, "POST", { prompt: "private question", wait: true });
    const page = await until(() => api("/v3/runs"), p => p.runs.length === 1, "private run indexed");
    assert.equal(page.runs[0].title, null);
    assert.equal((await api(path)).runs[0].title, null);
    assert.equal((await api("/v3/runs/" + run.id)).title, null);
  });

  await t.test("run identity, time and exact agent filters survive inline creation and slug reuse", async () => {
    const { api, rejects } = await tenant();
    const slug = "help";
    async function submit(key: string, agent?: string) {
      const session = await api("/v3/sessions", "POST", { key, agent, model: "mock/default", builtins: [] });
      const path = `/v3/sessions/${key}/runs`;
      const run = await api(path, "POST", { prompt: "[DELAY:50] Hello", wait: true });
      assert.equal(run.status, "completed");
      assert.ok(run.usage.activeMs > 0);
      return { session, run, path };
    }
    const first = await api("/v3/agents", "POST", { slug, name: "First" });
    const old = await submit("old", first.id);
    await api("/v3/agents/help", "DELETE");
    const next = await api("/v3/agents", "POST", { slug, name: "Next" });
    const fresh = await submit("new", slug);
    const inline = await submit("inline");
    assert.equal(old.session.agentId, first.id);
    assert.equal(fresh.session.agentId, next.id);
    assert.equal(inline.session.agentName, UNTITLED_AGENT);
    const indexed = await until(() => api("/v3/runs"), page =>
      page.runs.filter((r: { status: string }) => r.status === "completed").length === 3, "three completed indexed runs");
    for (const { session, run, path } of [old, fresh, inline]) {
      const item = indexed.runs.find((r: { id: string }) => r.id === run.id);
      const local = (await api(path)).runs[0];
      assert.equal(item.runId, run.id);
      assert.equal(local.runId, run.id);
      assert.equal(item.activeMs, run.usage.activeMs);
      assert.equal("sessionMs" in item || "agentMs" in item, false);
      const detail = await api(path + "/" + run.id + "?include=responses");
      const v2 = await api(`/v2/agents/${session.id}/runs/${run.id}?include=responses`);
      assert.equal(item.title, "[DELAY:50] Hello");
      assert.equal(local.title, item.title);
      assert.equal(detail.title, item.title);
      assert.equal("title" in v2, false);
      assert.deepEqual(await api("/v3/runs/" + run.id), {
        ...detail, scope: { resource: "/v3/runs/:runId", filters: { runId: run.id } },
      });
      assert.equal(detail.usage.activeMs, v2.usage.agentMs);
      assert.equal(detail.totals.activeTimeUsd, v2.totals.agentTimeUsd);
      assert.equal(typeof detail.totals.activeTimeUsd, "number");
      assert.equal("sessionTimeUsd" in detail.totals || "agentTimeUsd" in detail.totals, false);
      for (const row of [run, item, local, detail, await api(`/v3/runs/${run.id}`)]) {
        assert.equal(row.id, run.id);
        assert.equal(row.sessionId, session.id);
        assert.equal(row.agentId, session.agentId);
        assert.equal(row.agent, session.agent);
        assert.equal(row.agentName, session.agentName);
      }
    }
    for (const [query, expected] of [
      ["agent=help", [old, fresh]], ["agentSlug=help", [old, fresh]],
      ["agentId=" + first.id, [old]], ["agentId=" + next.id, [fresh]],
      ["agent=" + inline.session.agent, [inline]], ["agentId=" + inline.session.agentId, [inline]],
      ["agent=help&agentId=" + inline.session.agentId, []],
    ] as const) {
      const list = await api("/v3/runs?" + query);
      assert.deepEqual(list.runs.map((r: { id: string }) => r.id).sort(), expected.map(e => e.run.id).sort(), query);
      const summary = await api("/v3/runs/summary?groupBy=session&" + query);
      assert.equal(summary.totals.runs, expected.length, query);
      assert.deepEqual(summary.groups.map((g: { key: string }) => g.key).sort(), expected.map(e => e.session.id).sort(), query);
    }
    await rejects(400, "invalid_request", "/v3/runs?agentId=help");
    await rejects(400, "invalid_request", "/v3/runs/summary?agent=help&agentSlug=other");
    await api(`/v3/sessions/${old.session.id}`, "DELETE");
    const retained = await until(() => api("/v3/runs?agentId=" + first.id),
      page => page.runs[0]?.sessionDeleted === true, "deleted session's indexed run");
    assert.equal(retained.runs.length, 1);
    assert.equal(retained.runs[0].id, old.run.id);
    assert.equal(retained.runs[0].agentId, first.id);
    assert.equal(retained.runs[0].agent, slug);
    const fallback = await api("/v3/runs/" + old.run.id);
    assert.equal(fallback.indexedOnly, true);
    assert.equal(fallback.title, retained.runs[0].title);
    assert.equal(fallback.sessionId, old.session.id);
    assert.equal(fallback.agentId, first.id);
    assert.deepEqual((await api("/v3/runs/" + old.run.id + "/calls")).calls, []);
    const replacement = await api("/v3/runs?agentId=" + next.id);
    assert.deepEqual(replacement.runs.map((r: { id: string }) => r.id), [fresh.run.id]);
  });

  await t.test("legacy inline sessions are unassigned and forks are opt-in", async () => {
    const { api } = await tenant();
    const inline = await api("/v2/agents/inline", "PUT", { model: "mock/default", builtins: [] });
    const fork = await api("/v2/agents/inline/fork", "POST", { key: "customer-copy", forkRepo: false });
    const { sessions } = await api(`/v3/sessions?agent=${UNASSIGNED}`);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, inline.id);
    assert.equal(sessions[0].agent, null);
    assert.equal(sessions[0].agentId, null);
    assert.equal(sessions[0].agentName, null);
    const run = await api("/v3/sessions/inline/runs", "POST", { prompt: "hello", wait: true });
    assert.equal(run.agent, null);
    assert.equal(run.agentId, null);
    assert.equal(run.agentName, null);
    assert.equal((await api("/v3/sessions")).sessions.length, 1);
    const all = await api("/v3/sessions?includeSystem=true");
    assert.equal(all.sessions.find((s: { id: string }) => s.id === fork.id).kind, "system");
    assert.deepEqual((await api("/v3/agents")).agents, []);
    assert.equal((await api("/v2/agents")).agents.length, 2);
  });

  await t.test("the catalog isolates provider aliases by team and key scope", async () => {
    const owner = await tenant();
    const other = await tenant();
    await owner.api("/v2/key-scopes/research/providers/openai", "PUT", {
      apiKey: "fixture-provider-secret", modelAliases: { "research-only": "private-deployment" },
    });
    const path = "/v3/models?provider=openai&q=research-only&include=unavailable";
    const scoped = path + "&keyScope=research";
    const result = await owner.api(scoped);
    assert.deepEqual(result.models.map((m: { id: string }) => m.id), ["openai/research-only"]);
    assert.doesNotMatch(JSON.stringify(result), /fixture-provider-secret|private-deployment/);
    assert.deepEqual((await owner.api(path)).models, []);
    assert.deepEqual((await other.api(scoped)).models, []);
    const detail = "/v3/models/openai%2Fresearch-only?keyScope=research";
    const single = await owner.api(detail);
    assert.equal(single.id, "openai/research-only");
    assert.doesNotMatch(JSON.stringify(single), /fixture-provider-secret|private-deployment/);
    await other.rejects(404, "not_found", detail);
    await owner.rejects(404, "not_found", "/v3/models/camelrun%2Ffast");
  });

  await t.test("bulk reset distinguishes malformed stored models from account defaults", async () => {
    const { api, control } = await tenant();
    const invalid = ["numeric", "nested"];
    const normal = ["nullable", "omitted", "disabled", "zero"];
    const ids = new Map<string, string>();
    for (const slug of [...invalid, ...normal]) {
      await api("/v3/agents", "POST", { slug });
      const session = await api("/v3/sessions", "POST", { agent: slug, model: "mock/override" });
      ids.set(slug, session.id);
    }
    await control("legacy-models");
    for (const dryRun of [true, false]) {
      const result = await api("/v3/sessions/reset-models", "POST", { modelDiffers: true, dryRun });
      assert.equal(result.failed, 0);
      assert.deepEqual(result.skips, invalid.map(slug => ids.get(slug)).sort().map(id => ({ id, reason: "model_required" })));
      assert.equal(result.wouldSwitch, dryRun ? normal.length : 0);
      assert.equal(result.switched, dryRun ? 0 : normal.length);
      for (const [slug, id] of ids) {
        const session = await api("/v3/sessions/" + id);
        assert.equal(session.model, dryRun || invalid.includes(slug) ? "mock/override" : "camelrun/default", slug);
      }
    }
  });

  await t.test("a refused model does not stop another session from switching", async () => {
    const { api } = await tenant();
    const agent = await api("/v3/agents", "POST", { slug: "bulk", model: "mock/default" });
    const create = (model: string) => api("/v3/sessions", "POST", { agent: agent.id, model });
    const deleting = await create("mock/deleting");
    const refused = await create("mock/refuse-reset");
    await create("mock/other");
    const result = await api("/v3/sessions/reset-models", "POST", { modelDiffers: true, agent: agent.id });
    assert.equal(result.switched, 1);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.skips, [{ id: deleting.id, reason: "session_deleting" }]);
    assert.deepEqual(result.failures, [{ id: refused.id, reason: "model_unavailable" }]);
  });

  await t.test("replays use eval scopes, tenant isolation and paged trial results", async () => {
    const { api, rejects } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "recorded", model: "mock/echo", builtins: [] });
    const run = await api("/v3/sessions/recorded/messages", "POST", { prompt: "hello" });
    const start = `/v3/sessions/recorded/runs/${run.id}/replay`;
    const budget = { maxSpendUsd: 1 };
    await rejects(400, "invalid_request", start, "POST", { turn: 1 });
    const { id } = await api(start, "POST", { turn: 1, budget, trials: 2, tools: "recorded" });
    const path = "/v3/replays/" + id;
    const other = await tenant();
    const reader = client((await api("/v2/tokens", "POST", { name: "read", scopes: ["agent:read"] })).token);
    const runner = client((await api("/v2/tokens", "POST", { name: "run", scopes: ["agent:run"] })).token);
    for (const [suffix, method] of [["", "GET"], ["/cancel", "POST"]]) {
      await other.rejects(404, "eval_run_not_found", path + suffix, method);
      await client(session.sessionToken).rejects(403, "forbidden", path + suffix, method);
    }
    await reader.rejects(403, "forbidden", path + "/cancel", "POST");
    await runner.rejects(403, "forbidden", path);
    await rejects(400, "invalid_request", path + "?resultsLimit=0");
    const first = await until(() => reader.api(path + "?resultsLimit=1"), r => !!r.endedAt, "replay results");
    assert.equal(first.evalSet, "@replay");
    assert.equal(first.replay.runId, run.id);
    assert.equal(first.results.length, 1);
    assert.ok(first.nextCursor && first.coverage.truncated);
    assert.equal(first.nextCursor, first.resultsNextCursor);
    const last = await api(path + "?resultsCursor=" + encodeURIComponent(first.nextCursor));
    assert.equal(last.nextCursor, null);
    assert.deepEqual([...first.results, ...last.results], (await api("/v2/evals/runs/" + id)).results);
    assert.equal((await api(path + "?results=false")).results, undefined);

    const pending = await api(start, "POST", { turn: 1, budget, trials: 10 });
    const cancelled = await runner.api("/v3/replays/" + pending.id + "/cancel", "POST");
    assert.ok(cancelled.cancelling || cancelled.status === "cancelled");
    await until(() => api("/v3/replays/" + pending.id), r => r.status === "cancelled", "cancelled replay");

    await api("/v2/evals/sets/sample", "PUT", {
      name: "Sample", cases: [{ id: "one", input: { prompt: "hello" }, graders: [{ type: "exact", value: "hello" }] }],
    });
    const ordinary = await api("/v2/evals/runs", "POST", {
      evalSet: "sample", budget, variants: [{ name: "echo", config: { model: "mock/echo" } }],
    });
    await rejects(404, "eval_run_not_found", "/v3/replays/" + ordinary.id);
    await rejects(404, "eval_run_not_found", "/v3/replays/" + ordinary.id + "/cancel", "POST");
    const untouched = await api("/v2/evals/runs/" + ordinary.id);
    assert.ok(!untouched.cancelling && untouched.status !== "cancelled");
  });

  await t.test("session tokens and legacy scopes retain their boundaries across versions", async () => {
    const { api, rejects, request } = await tenant();
    const agent = await api("/v3/agents", "POST", { slug: "shared", model: "mock/default", builtins: [] });
    const a = await api("/v3/sessions", "POST", { agent: agent.id, key: "a" });
    const b = await api("/v3/sessions", "POST", { agent: agent.id, key: "b" });
    assert.ok(a.sessionToken?.startsWith("agt_tok_"));
    const scoped = client(a.sessionToken);
    assert.equal((await scoped.api("/v2/agents/a")).id, a.id);
    assert.equal((await scoped.api("/v3/sessions/a")).id, a.id);
    await scoped.rejects(403, "forbidden", "/v3/models");
    await scoped.rejects(403, "forbidden", "/v3/models/openai%2Fgpt-5");
    await scoped.rejects(403, "forbidden", "/v3/sessions/b");
    await scoped.rejects(403, "forbidden", "/v3/sessions/nonexistent");
    await scoped.rejects(403, "forbidden", "/v3/sessions/nonexistent/messages", "POST", { prompt: "denied" });
    await scoped.rejects(403, "forbidden", `/v3/sessions/${b.id}/messages`, "POST", { prompt: "forbidden" });
    await scoped.rejects(403, "forbidden", "/v3/sessions/a", "DELETE");
    await scoped.rejects(403, "forbidden", "/v3/sessions", "POST", { agent: agent.id });
    const own = await scoped.api("/v3/sessions/a/runs", "POST", { prompt: "allowed", wait: true });
    assert.equal(own.sessionId, a.id);
    const sibling = client(b.sessionToken);
    await scoped.rejects(403, "forbidden", "/v3/sessions");
    await rejects(503, "updating", "/v3/sessions?prefix=old-index");
    const legacy = "/v3/sessions?prefix=old-model";
    const pending = await request(legacy + "&modelDiffers=true");
    assert.equal(pending.status, 503);
    const { error } = await pending.json() as { error: { code: string; legacyCode: string } };
    assert.equal(error.code, "updating");
    assert.equal(error.legacyCode, "do_update_pending");
    assert.equal((await api(legacy + "&modelDiffers=false")).counts.total, 0);
    assert.equal((await api(legacy)).counts.total, 0);
    await scoped.rejects(403, "forbidden", "/v3/analytics/sql", "POST", { sql: "SELECT * FROM calls" });
    const hook = { url: "https://hooks.example.org/team" };
    for (const [method, path] of [["GET", ""], ["POST", ""], ["PATCH", "/id"], ["DELETE", "/id"], ["POST", "/id/test"]]) {
      await scoped.rejects(403, "forbidden", "/v3/webhooks" + path, method, method === "GET" ? undefined : hook);
    }
    // The existing deferred sender gate also protects subscriptions created through v3.
    await rejects(503, "updating", "/v3/webhooks", "POST", hook);
    assert.deepEqual((await api("/v3/webhooks")).webhooks, []);
    await sibling.rejects(403, "forbidden", `/v3/sessions/a/runs/${own.id}/calls`);
    await sibling.rejects(404, "run_not_found", `/v3/runs/${own.id}/calls`);
    assert.equal((await scoped.api(`/v3/runs/${own.id}`)).sessionId, a.id);
    const other = await tenant();
    await sibling.rejects(404, "run_not_found", `/v3/runs/${own.id}`);
    await other.rejects(404, "run_not_found", `/v3/runs/${own.id}`);
    await other.rejects(404, "run_not_found", `/v3/runs/${own.id}/calls`);
    await other.rejects(404, v3ErrorCode("definition_not_found"), `/v3/agents/${agent.id}`);
    await other.rejects(404, v3ErrorCode("agent_not_found"), `/v3/sessions/${a.id}`);
    const wildcard = client((await api("/v2/tokens", "POST", { scopes: ["agent:*"] })).token);
    assert.equal((await wildcard.api("/v2/agents/b")).id, b.id);
    for (const path of ["/v3/sessions", "/v3/sessions/b", `/v3/sessions/${a.id}`, "/v3/runs",
      "/v3/runs/summary", `/v3/runs/${own.id}`, `/v3/runs/${own.id}/calls`]) {
      await wildcard.rejects(403, "forbidden", path);
    }
    await wildcard.rejects(403, "forbidden", "/v3/sessions/a/messages", "POST", { prompt: "denied" });
    await wildcard.rejects(403, "forbidden", "/v3/sessions/b", "DELETE");
    await wildcard.rejects(403, "forbidden", "/v3/sessions", "POST", { agent: agent.id });
    for (const { rejects } of [scoped, wildcard]) {
      await rejects(403, "forbidden", "/v3/agents", "POST", { slug: "extra" });
      await rejects(403, "forbidden", `/v3/agents/${agent.id}`, "PATCH", { name: "new" });
      await rejects(403, "forbidden", "/v3/agents/shared", "PUT", { instructions: "new" });
      await rejects(403, "forbidden", "/v3/agents/shared", "DELETE");
      await rejects(403, "forbidden", "/v3/sessions", "POST", { key: "implicit" });
    }
    assert.equal((await api("/v3/agents")).agents.length, 1);
  });

  await t.test("both REST starts validate without executing and normalize retry keys before dispatch", async () => {
    const { api, rejects } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "aliases" });
    const scoped = client(session.sessionToken);
    const path = "/v3/sessions/aliases/workflows";
    const body = { code: "return 42", budgetUsd: 1, wait: true, notify: null };
    for (const route of [path, "/v3/workflows"]) {
      const check = { ...body, validateOnly: true, requestId: "check" };
      const result = await api(route, "POST", check);
      assert.equal(result.valid, true);
      assert.equal(result.workflowId, undefined);
      await scoped.rejects(403, "forbidden", route, "POST", check);
      for (const flags of [{ validateOny: true }, { unexpected: 1 }, { validateOnly: "true" }, { validateOnly: null }, { requestId: 42 },
        { requestId: " " }, { requestId: "first", idempotencyKey: "second" }]) {
        await rejects(400, "invalid_request", route, "POST", { ...body, ...flags });
      }
    }
    assert.deepEqual((await api(path)).workflows, []);
    await rejects(404, "session_not_found", "/v3/sessions/workflow-host");
    await scoped.rejects(403, "forbidden", "/v3/workflows", "POST", body);
    for (const [route, start] of [[path, scoped.api], ["/v3/workflows", api]] as const) {
      const input = { validateOny: true, nested: { unexpected: 1 } };
      const compatible = await start(route, "POST", {
        ...body, code: "return input", input, notifyOnComplete: false,
        allowInteractivePark: true, codeHash: "ignored", preludeHash: "ignored", runnerAuth: {},
      });
      assert.deepEqual(compatible.result, input);
      const first = await start(route, "POST", { ...body, requestId: "retry", validateOnly: false });
      assert.ok(first.workflowId);
      assert.equal(first.result, 42);
      const retry = await start(route, "POST", { ...body, idempotencyKey: "retry" });
      // Finished steps share the replay scope. Only active retries must return the same ID.
      assert.equal(first.replayScope, "wf:retry");
      assert.equal(retry.replayScope, first.replayScope);
      const slow = { ...body, code: "await wf.sleep(60000)", wait: false };
      const active = await start(route, "POST", { ...slow, requestId: "active" });
      const attached = await start(route, "POST", { ...slow, idempotencyKey: "active" });
      assert.equal(attached.workflowId, active.workflowId);
      const target = active.taskId ? "/v3/workflows/" + encodeURIComponent(active.taskId) : path + "/" + active.workflowId;
      await start(target + "/cancel", "POST");
    }
  });

  await t.test("session workflows share v2 records, access checks and resume budgets", async () => {
    const { api, rejects, request } = await tenant();
    const session = await api("/v3/sessions", "POST", { key: "work" });
    const scoped = client(session.sessionToken);
    const path = "/v3/sessions/work/workflows";
    const legacy = "/v2/agents/work/workflows";
    const res = await request(path, "POST", { code: "await wf.sleep(60000);", wait: false, budgetUsd: 1 });
    assert.equal(res.status, 202);
    const { workflowId } = await res.json() as { workflowId: string };
    const item = path + "/" + workflowId;
    const old = legacy + "/" + workflowId;
    const { scope, ...record } = await until(() => api(old), w => w.status === "parked", "workflow parked");
    const { coverage, scope: selection, nextCursor, ...current } = await scoped.api(item);
    assert.equal(selection.filters.session, "work");
    assert.deepEqual(current, { ...record, replayScope: scope });
    const list = await api(`/v3/sessions/${session.id}/workflows?status=parked&limit=1`);
    assert.deepEqual(list.workflows, [current]);
    assert.deepEqual((await api(path + "?status=completed")).workflows, []);
    for (const route of [legacy, path]) {
      await scoped.rejects(400, "budget_required", route + "/" + workflowId + "/resume", "POST", { budgetUsd: null });
      await scoped.rejects(403, "forbidden", route, "POST", { code: "return 1", actor: "other" });
      await rejects(404, "workflow_not_found", route + "/missing");
    }
    assert.equal((await scoped.api(item + "/resume", "POST", { budgetUsd: 2 })).workflowId, workflowId);
    assert.equal((await api(item + "/resume", "POST", { budgetUsd: null })).workflowId, workflowId);
    await api("/v3/sessions", "POST", { key: "other" });
    await scoped.rejects(403, "forbidden", "/v3/sessions/other/workflows");
    await scoped.rejects(403, "forbidden", "/v3/workflows/validate", "POST", { code: "return 1" });
    const other = await tenant();
    await other.api("/v3/sessions", "POST", { key: "work" });
    await other.rejects(404, "workflow_not_found", item);
    const stopped = await api(item + "/cancel", "POST");
    assert.equal(stopped.status, "stopped");
    assert.equal((await api(old)).status, "stopped");
  });

  await t.test("workflow pages and failed starts preserve script errors and ignore unsupported filters", async () => {
    const { request, api } = await tenant();
    await api("/v3/sessions", "POST", { key: "errors" });
    const path = "/v3/sessions/errors/workflows";
    const message = "agent definition Agent Definition";
    const body = { code: `throw new Error("${message}")`, wait: true };
    const ids = [];
    for (const route of [path, path, "/v3/workflows"]) {
      const failed = await request(route, "POST", body);
      assert.equal(failed.status, 422);
      const record = await failed.json() as Record<string, any>;
      assert.ok(record.workflowId);
      assert.ok(record.error.message.includes(message));
      const key = record.sessionKey ?? "errors";
      const original = await api(`/v2/agents/${key}/workflows/${record.workflowId}`);
      assert.deepEqual(record.error, original.error);
      assert.deepEqual((await api(`/v3/sessions/${key}/workflows/${record.workflowId}`)).error, original.error);
      if (route === path) ids.push(record.workflowId);
      else assert.ok(record.taskId);
    }
    const page = await api(path + "?limit=1&status=unknown");
    assert.equal(page.scope.filters.status, undefined);
    assert.equal(page.workflows[0].workflowId, ids[1]);
    assert.ok(page.workflows[0].error.message.includes(message));
    assert.equal(page.nextCursor, ids[1]);
    assert.equal(page.coverage.truncated, true);
    const next = await api(path + "?limit=1&status=failed&cursor=" + page.nextCursor);
    assert.equal(next.workflows[0].workflowId, ids[0]);
    assert.equal(next.coverage.truncated, false);
    assert.equal(next.nextCursor, null);
    assert.equal((await api("/v2/agents/errors/workflows?limit=1&cursor=" + page.nextCursor)).workflows[0].workflowId, ids[1]);
  });

  await t.test("managed handles work across versions and resume a real budget pause", async () => {
    const { api } = await tenant();
    const body = {
      code: "await wf.agent('[COST:0.002] one'); await wf.agent('[COST:0.002] two'); return input;",
      input: { agentId: "customer data" }, budgetUsd: 0.0015, waitSeconds: 15,
    };
    assert.deepEqual(await api("/v3/workflows/validate", "POST", body), await api("/v2/workflows/validate", "POST", body));
    const entry = await api("/v3/workflows", "POST", body);
    assert.equal(entry.status, "idle");
    assert.match(entry.hint, /v3\/sessions/);
    const handle = "/workflows/" + encodeURIComponent(entry.taskId);
    assert.equal((await api("/v2" + handle)).workflowId, entry.workflowId);
    await api(`/v3/sessions/${entry.sessionKey}/workflows/${entry.workflowId}/resume`, "POST", { budgetUsd: 1 });
    const done = await api("/v3" + handle + "?cursor=0&waitSeconds=15");
    assert.equal(done.status, "completed");
    assert.deepEqual(done.result, body.input);
    assert.equal((await api("/v3" + handle + "/cancel", "POST")).cancelled, false);
  });

  await t.test("a parked workflow stays active on a timer and waits on a person", async () => {
    const { api } = await tenant();
    const s = await api("/v3/sessions", "POST", { key: "work", builtins: ["human"] });
    const path = `/v3/sessions/${s.id}`;
    const workflows = "/v2/agents/work/workflows";
    for (const [code, kind, state] of [
      ["await wf.sleep(60_000);", "timer", STATUS.active],
      ['return await wf.tool("ask_human", { question: "Proceed?" });', "human", STATUS.waiting],
    ] as const) {
      const { workflowId } = await api(workflows, "POST", { code, wait: false });
      const workflow = `${workflows}/${workflowId}`;
      const parked = await until(() => api(workflow), w => w.status === "parked", `${kind} wait`);
      assert.equal(parked.waiting[0].kind, kind);
      const detail = await api(path);
      assert.equal(detail.state, state);
      assert.equal(detail.status, "idle");
      assert.equal((await api(`/v3/sessions?state=${state}`)).sessions[0].id, s.id);
      const { workflowWaits } = await api(path + "/inputs");
      assert.equal(workflowWaits.length, kind === "human" ? 1 : 0);
      await api(workflow + "/cancel", "POST");
      await until(() => api(path), session => session.state === STATUS.idle, "workflow cancellation");
    }
  });

  await t.test("slot history excludes the pause and counts the resumed segment of the same run", async () => {
    // Test without a follow-up. A locally queued turn can hold its own lease on this session.
    const { api } = await tenant();
    const s = await api("/v3/sessions", "POST", { key: "approval", builtins: ["human"], model: "mock/default" });
    const path = `/v3/sessions/${s.id}`;
    const slots = `/v3/slots/history?agent=${s.agentId}&bucketMs=86400000`;
    const waiting = await api(path + "/messages", "POST", {
      prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true,
    });
    assert.equal(waiting.status, "input_required");
    const [before] = (await api(slots)).buckets;
    assert.equal(before.agentId, s.agentId);
    assert.equal(before.running, 1);
    const input = (await api(path + "/inputs")).runs[0].inputs[0];
    const [paused] = (await api(slots + `&since=${before.end - 1}`)).buckets;
    assert.equal(paused.running, 0);
    assert.equal(paused.queued, 0);
    const answered = await api(path + `/inputs/${input.id}`, "POST", { answer: "A", wait: true });
    assert.equal(answered.status, "completed");
    assert.equal(answered.id, waiting.id);
    const [resumed] = (await api(slots + `&since=${paused.end - 1}`)).buckets;
    assert.equal(resumed.running, 1);
    assert.equal(resumed.queued, 0);
    assert.equal(resumed.limitScope, "tenant");
  });

  await t.test("state follows open work, including a queued run behind a human input", async () => {
    const { api, rejects } = await tenant();
    const s = await api("/v3/sessions", "POST", { key: "chat", builtins: ["human"], model: "mock/default" });
    const path = `/v3/sessions/${s.id}`;
    async function check(state: string) {
      const detail = await api(path);
      assert.equal(detail.state, state);
      assert.equal(detail.status, (await api("/v2/agents/chat")).status);
      const { sessions } = await api(`/v3/sessions?state=${state}`);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].id, s.id);
      assert.equal(sessions[0].state, state);
    }
    await rejects(400, "invalid_request", "/v3/sessions?state=completed");
    await rejects(400, "invalid_request", "/v3/sessions?status=idle");
    await check(STATUS.idle);
    const active = await api(path + "/runs", "POST", { prompt: "[DELAY:10000] wait", wait: false });
    await check(STATUS.active);
    assert.deepEqual((await api(`/v3/sessions?state=${STATUS.idle}`)).sessions, []);
    await api(path + `/runs/${active.id}/cancel`, "POST");
    await until(() => api(path), session => session.state === STATUS.idle, "cancelled run to release session");
    const waiting = await api(path + "/messages", "POST", { prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true });
    assert.equal(waiting.status, "input_required");
    assert.equal(waiting.sessionId, s.id);
    assert.equal(waiting.agentId, s.agentId);
    assert.equal(waiting.agent, s.agent);
    assert.equal(waiting.agentName, s.agentName);
    const queued = await api(path + "/runs", "POST", { prompt: "follow up", supersedeInputs: false, wait: false });
    assert.equal(queued.status, "queued");
    await check(STATUS.waiting);
    const input = (await api(path + "/inputs")).runs[0].inputs[0];
    const answered = await api(path + `/inputs/${input.id}`, "POST", { answer: "A", wait: true });
    assert.equal(answered.status, "completed");
    const run = path + `/runs/${waiting.id}`;
    const flat = `/v3/runs/${waiting.id}`;
    await until(() => api(path + `/runs/${queued.id}`), r => r.status === "completed", "queue to drain");
    await check(STATUS.idle);
    assert.equal((await api(run)).sessionId, s.id);
    await until(() => api("/v3/runs"), page => page.runs.some((r: { runId: string, sessionId: string }) =>
      r.runId === waiting.id && r.sessionId === s.id), "session run in tenant index");
    assert.equal((await api(flat)).sessionId, s.id);
    const summary = await api(`/v3/runs/summary?session=${s.id}&groupBy=session`);
    assert.equal(summary.groupBy, "session");
    assert.equal(summary.scope.filters.session, s.id);
    assert.equal(summary.groups[0].sessionKey, "chat");
    const page = await api(path + "/history?limit=1&before=latest");
    assert.equal(page.nextCursor, String(page.nextBefore));
    assert.ok(page.nextBefore > 0);
    const forward = await api(path + "/history?after=0&limit=500");
    assert.ok(forward.nextAfter > 0);
    assert.equal(forward.nextCursor, null);
    const first = await api(path + "/history?after=0&limit=1");
    assert.equal(first.nextCursor, String(first.nextAfter));
    const exact = await api(path + "/history?after=0&limit=" + forward.messages.length);
    assert.equal(exact.nextAfter, forward.nextAfter);
    assert.equal(exact.nextCursor, null);
    assert.equal(exact.coverage.truncated, false);
    const poll = await api(path + "/events?after=latest");
    assert.ok(poll.nextAfter > 0);
    assert.equal(poll.nextCursor, null);
    assert.equal((await api(path + "/schedules")).nextCursor, null);
    const { calls } = await api(run + "/calls");
    assert.ok(calls.some((c: { kind: string }) => c.kind === "model"));
    assert.ok(calls.some((c: { kind: string }) => c.kind === "tool"));
    const flatCalls = await api(flat + "/calls");
    assert.deepEqual(flatCalls.calls, calls);
    assert.deepEqual(flatCalls.scope, { resource: "/v3/runs/:runId/calls", filters: { runId: waiting.id } });
    assert.equal(flatCalls.coverage.source, "session");
    assert.equal(flatCalls.nextCursor, null);
    assert.equal((await api(`/v2/agents/chat/runs/${waiting.id}`)).agentId, s.id);
    const deletion = await api(path, "DELETE");
    assert.equal(deletion.sessionId, s.id);
    assert.equal(deletion.statusUrl, path + "/deletion");
    assert.equal((await api(deletion.statusUrl)).sessionId, s.id);
  });
});
