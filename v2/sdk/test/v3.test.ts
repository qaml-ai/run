import assert from "node:assert/strict";
import { test } from "node:test";
import { v3Routes as manifest } from "../../worker/src/v3-routes.ts";
import { CamelRunError } from "../src/index.ts";
import { CamelRunV3, v3Routes, type NotFoundCode, type V3Operation } from "../src/v3.ts";

test("all v3 operations match the worker manifest", async () => {
  assert.deepEqual(v3Routes, manifest, "refresh with cp v2/worker/src/v3-routes.ts v2/sdk/src/");
  const sent: string[] = [];
  const client = new CamelRunV3({ apiKey: "test", baseUrl: "https://example.test/", fetch: async (url, init) => {
    assert.equal(init?.headers?.Authorization, "Bearer test");
    sent.push(`${init?.method} ${url}`);
    return Response.json({});
  } });
  const params = { agent: "help", session: "ticket #1", runId: "run_1", inputId: "in", scheduleId: "sched", workflowId: "wf_1", handle: "workflow:a:wf_1",
    personId: "person@example.org", slug: "signup", id: "obj_1", key: "monitor" };
  for (const operation of Object.keys(manifest) as V3Operation[]) {
    const [method, template] = manifest[operation];
    await client.request(operation, { params });
    const path = template.replace(":agent", "help").replace(":session", "ticket%20%231")
      .replace(":runId", "run_1").replace(":inputId", "in").replace(":scheduleId", "sched")
      .replace(":workflowId", "wf_1").replace(":handle", "workflow%3Aa%3Awf_1")
      .replace(":personId", "person%40example.org").replace(":slug", "signup").replace(":id", "obj_1").replace(":key", "monitor");
    assert.equal(sent.pop(), `${method} https://example.test${path}`);
  }
  await assert.rejects(client.sessions.get(".."), { code: "invalid_request" });
  assert.deepEqual(sent, []);
});

test("session prompts, messages and starts send traceparent outside the request body", async () => {
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const client = new CamelRunV3({ apiKey: "test", fetch: async (url, init) => {
    assert.equal(init?.headers?.traceparent, traceparent);
    if (url.endsWith("/sessions")) assert.equal(init?.headers?.["Idempotency-Key"], "retry");
    assert.deepEqual(JSON.parse(String(init?.body)), url.endsWith("/inputs/inp_1") ? { answer: "done" } : { prompt: "start" });
    return Response.json({});
  } });
  await client.sessions.create({ prompt: "start" }, { traceparent, idempotencyKey: "retry" });
  await client.sessions.send("ticket", { prompt: "start" }, { traceparent });
  await client.runs.start("ticket", { prompt: "start" }, { traceparent });
  await client.sessions.answerInput("ticket", "inp_1", { answer: "done" }, { traceparent });
});

test("agent writes keep secretsFrom out of the defaults", async () => {
  const client = new CamelRunV3({ apiKey: "test", baseUrl: "https://example.test", fetch: async (url, init) => {
    assert.equal(new URL(url).searchParams.get("secretsFrom"), "source");
    assert.ok(!("secretsFrom" in JSON.parse(String(init?.body))));
    return Response.json({});
  } });
  const options = { secretsFrom: "source" };
  await client.agents.create({ slug: "copy" }, options);
  await client.agents.replace("copy", {}, options);
  await client.agents.update("copy", {}, options);
});

test("custom sandbox resources round-trip on agents and new sessions", async () => {
  const sandbox = { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 } };
  const client = new CamelRunV3({ apiKey: "test", fetch: async (url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.sandbox, sandbox);
    return Response.json(url.endsWith("/sessions") ? body : { config: body });
  } });
  if (false) {
    // @ts-expect-error Custom sizes require memoryMib and diskMb.
    client.sessions.create({ sandbox: { instanceType: { vcpu: 8 } } });
    // @ts-expect-error Cloudflare has no named preset above standard-4.
    client.agents.update("large", { sandbox: { instanceType: "standard-5" } });
  }
  const agent = await client.agents.update("large", { sandbox });
  assert.deepEqual(agent.config.sandbox?.instanceType, sandbox.instanceType);
  const session = await client.sessions.create({ sandbox });
  assert.deepEqual(session.sandbox?.instanceType, sandbox.instanceType);
});

test("session updates replace or clear the sandbox without sending other settings", async () => {
  const sent: unknown[] = [];
  const client = new CamelRunV3({ apiKey: "test", fetch: async (url, init) => {
    assert.equal(new URL(url).pathname, "/v3/sessions/build/config");
    assert.equal(init?.method, "PATCH");
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({});
  } });
  const sandbox = { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 } };
  await client.sessions.updateConfig("build", { sandbox });
  await client.sessions.updateConfig("build", { sandbox: null });
  assert.deepEqual(sent, [{ sandbox }, { sandbox: null }]);
});

test("session uploads return references ready to send", async () => {
  const files = [{ path: "uploads/id/a", commit: "a".repeat(64), contentType: "text/plain" }];
  const input = [{ name: "a", text: "hello" }];
  const client = new CamelRunV3({ apiKey: "test", fetch: async (url, init) => {
    assert.equal(init?.method, "POST");
    const upload = url.endsWith("/v3/sessions/ticket/files");
    assert.deepEqual(JSON.parse(String(init?.body)), upload ? { files: input } : { prompt: "Read", files });
    return Response.json(upload ? { files } : { id: "run" });
  } });
  const uploaded = await client.sessions.uploadFiles("ticket", input);
  assert.deepEqual(uploaded.files, files);
  assert.equal((await client.sessions.send("ticket", { prompt: "Read", ...uploaded })).id, "run");
});

test("workflow methods preserve IDs, null budgets and event cursors", async () => {
  const requests: unknown[] = [];
  const { workflows } = new CamelRunV3({ apiKey: "test", baseUrl: "https://example.test", fetch: async (url, init) => {
    requests.push([init?.method, new URL(url).pathname + new URL(url).search, init?.body && JSON.parse(String(init.body))]);
    return Response.json({});
  } });
  const body = { code: "return input", input: false };
  const handle = "workflow:work:wf_1";
  await workflows.start("work", body);
  await workflows.list("work", { status: "idle", cursor: "wf_2" });
  await workflows.get("work", "wf_1");
  await workflows.resume("work", "wf_1", { budgetUsd: null });
  await workflows.cancel("work", "wf_1");
  await workflows.validate(body);
  await workflows.startEntry(body);
  await workflows.getEntry(handle, { cursor: 0 });
  await workflows.cancelEntry(handle);
  const path = "/v3/sessions/work/workflows";
  const entry = "/v3/workflows/workflow%3Awork%3Awf_1";
  assert.deepEqual(requests, [
    ["POST", path, body], ["GET", path + "?status=idle&cursor=wf_2", undefined], ["GET", path + "/wf_1", undefined],
    ["POST", path + "/wf_1/resume", { budgetUsd: null }], ["POST", path + "/wf_1/cancel", undefined],
    ["POST", "/v3/workflows/validate", body], ["POST", "/v3/workflows", body],
    ["GET", entry + "?cursor=0", undefined], ["POST", entry + "/cancel", undefined],
  ]);
});

test("workflow starts distinguish validation from execution and forward retry aliases", async () => {
  const { workflows } = new CamelRunV3({ apiKey: "test", fetch: async (_, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.requestId, "retry");
    return Response.json(body.validateOnly ? { valid: true } : { workflowId: "wf", taskId: "task" });
  } });
  const body = { code: "return 1", requestId: "retry" };
  if (false) {
    // @ts-expect-error A misspelled validation flag could start paid session work.
    workflows.start("work", { code: "return 1", budgetUsd: 1, validateOny: true });
    // @ts-expect-error Managed starts must catch the same typo.
    workflows.startEntry({ code: "return 1", budgetUsd: 1, validateOny: true });
    const typo = { ...body, validateOny: true };
    // @ts-expect-error Inferred variables must also reject excess keys.
    workflows.start("work", typo);
    // @ts-expect-error Inferred variables must also reject excess keys.
    workflows.startEntry(typo);
  }
  const check = await workflows.start("work", { ...body, validateOnly: true, pauseOnBudget: false });
  const preflight = await workflows.startEntry({ ...body, validateOnly: true, waitSeconds: 1 });
  const valid: boolean[] = [check.valid, preflight.valid];
  assert.deepEqual(valid, [true, true]);
  const ids: string[] = [
    (await workflows.start("work", body)).workflowId,
    (await workflows.start("work", { ...body, validateOnly: false })).workflowId,
    (await workflows.startEntry(body)).taskId,
    (await workflows.startEntry({ ...body, validateOnly: false })).taskId,
  ];
  assert.deepEqual(ids, ["wf", "wf", "task", "task"]);
  for (const validateOnly of [true, false]) {
    const session = await workflows.start("work", { ...body, validateOnly });
    const entry = await workflows.startEntry({ ...body, validateOnly });
    // @ts-expect-error A dynamic flag can return validation without a workflow ID.
    assert.equal(session.workflowId, validateOnly ? undefined : "wf");
    // @ts-expect-error A dynamic flag can return validation without a handle.
    assert.equal(entry.taskId, validateOnly ? undefined : "task");
  }
});

test("422 workflow errors retain the failed record", async () => {
  const record = { workflowId: "wf_1", status: "failed", error: { message: "agent definition", code: "script_failed" } };
  const client = new CamelRunV3({ apiKey: "test", fetch: async () => Response.json(record, { status: 422 }) });
  await assert.rejects(client.workflows.start("work", { code: "throw Error()" }), {
    status: 422, code: record.error.code, message: record.error.message, workflow: record,
  });
});

test("v3 preserves inline creation, nested and indexed reads, cursors and JSON envelopes", async () => {
  const requests: unknown[] = [];
  const client = new CamelRunV3({ apiKey: "test", baseUrl: "https://example.test", fetch: async (url, init) => {
    requests.push([init?.method, url.slice("https://example.test".length), init?.body && JSON.parse(String(init.body)),
      init?.headers?.["Idempotency-Key"]]);
    if (url.endsWith("/agents")) return Response.json({ id: "agent_help" });
    if (url.endsWith("/sessions")) return Response.json({ id: "agt_1", state: "idle" });
    if (url.endsWith("/runs")) return Response.json({ id: "run_1", sessionId: "agt_1" });
    return Response.json({ sessions: [], nextCursor: "a/b", nextAfter: 9 });
  } });
  const agent = await client.agents.create({ slug: "help" });
  const session = await client.sessions.create({ agent: agent.id });
  assert.equal(session.state, "idle");
  await client.sessions.create({ instructions: "Help" }, { idempotencyKey: "retry" });
  await client.sessions.list({ state: "queued" });
  const page = await client.sessions.list({ state: "waiting", includeSystem: false, modelDiffers: true });
  assert.equal(page.nextCursor, "a/b");
  await client.sessions.resetModels({ ids: [session.id], dryRun: true });
  const run = await client.runs.start(session.id, { prompt: "Hello", wait: false });
  assert.equal(run.sessionId, session.id);
  await client.runs.getForSession(session.id, run.id);
  await client.calls.list(run.id, { responseOffset: 0 });
  await client.calls.listForSession(session.id, run.id);
  assert.equal((await client.sessions.events(session.id, { after: 0 })).nextAfter, 9);
  await client.sessions.history(session.id, { before: "latest" });
  await client.issues.list({ state: "open", agent: "help" });
  await client.issues.get("iss_1");
  await client.issues.update("iss_1", { state: "ignored" });
  assert.deepEqual(requests, [
    ["POST", "/v3/agents", { slug: "help" }, undefined],
    ["POST", "/v3/sessions", { agent: "agent_help" }, undefined],
    ["POST", "/v3/sessions", { instructions: "Help" }, "retry"],
    ["GET", "/v3/sessions?state=queued", undefined, undefined],
    ["GET", "/v3/sessions?state=waiting&includeSystem=false&modelDiffers=true", undefined, undefined],
    ["POST", "/v3/sessions/reset-models", { ids: ["agt_1"], dryRun: true }, undefined],
    ["POST", "/v3/sessions/agt_1/runs", { prompt: "Hello", wait: false }, undefined],
    ["GET", "/v3/sessions/agt_1/runs/run_1", undefined, undefined],
    ["GET", "/v3/runs/run_1/calls?responseOffset=0", undefined, undefined],
    ["GET", "/v3/sessions/agt_1/runs/run_1/calls", undefined, undefined],
    ["GET", "/v3/sessions/agt_1/events?after=0", undefined, undefined],
    ["GET", "/v3/sessions/agt_1/history?before=latest", undefined, undefined],
    ["GET", "/v3/issues?state=open&agent=help", undefined, undefined],
    ["GET", "/v3/issues/iss_1", undefined, undefined],
    ["PATCH", "/v3/issues/iss_1", { state: "ignored" }, undefined],
  ]);
});

test("v3 slots history forwards agent filters and grouped continuations separately", async () => {
  const page = { buckets: [], scope: { groupBy: "agent" }, coverage: { truncated: true }, nextCursor: null };
  const requests: Record<string, string>[] = [];
  const client = new CamelRunV3({ apiKey: "test", fetch: async (url, init) => {
    assert.equal(init?.method, "GET");
    assert.equal(new URL(url).pathname, "/v3/slots/history");
    requests.push(Object.fromEntries(new URL(url).searchParams));
    return Response.json(page);
  } });
  const range = { since: 0, until: "1970-01-01T02:00:00Z", bucketMs: 3_600_000, groupBy: "agent" } as const;
  const cursor = "agent_" + "a".repeat(32);
  assert.deepEqual(await client.slots.history({ ...range, agent: "help" }), page);
  assert.deepEqual(await client.slots.history({ ...range, cursor }), page);
  const query = { since: "0", until: "1970-01-01T02:00:00Z", bucketMs: "3600000", groupBy: "agent" };
  assert.deepEqual(requests, [{ ...query, agent: "help" }, { ...query, cursor }]);
});

test("v3 returns distinct not-found codes on the shared CamelRunError", async () => {
  const client = new CamelRunV3({ apiKey: "test", baseUrl: "https://example.test", fetch: async url => {
    const code: NotFoundCode = url.includes("/agents/") ? "agent_not_found" : "session_not_found";
    return Response.json({ error: { code, message: "Missing" } }, { status: 404 });
  } });
  await assert.rejects(client.agents.get("x"), e => e instanceof CamelRunError && e.code === "agent_not_found");
  await assert.rejects(client.sessions.get("x"), e => e instanceof CamelRunError && e.code === "session_not_found");
});

test("rejects invalid bearer values before handing them to fetch", () => {
  for (const apiKey of ["dummy\nvalue", "dummy\rvalue", "dummy value", "dummy\u0100"]) {
    assert.throws(() => new CamelRunV3({ apiKey }), { code: "invalid_api_key", message: "Invalid API key format" });
  }
});

test("v3 replay helpers preserve the cut, budget and opaque results cursor", async () => {
  const requests: unknown[] = [];
  const client = new CamelRunV3({ apiKey: "test", baseUrl: "https://example.test", fetch: async (url, init) => {
    requests.push([init?.method, new URL(url).pathname + new URL(url).search, init?.body && JSON.parse(String(init.body))]);
    return Response.json({ id: "evr_1" });
  } });
  const body = { atSeq: 42, budget: { maxSpendUsd: 0.1 } };
  const { id } = await client.replays.start("ticket", "run_1", body);
  await client.replays.get(id, { resultsLimit: 1, resultsCursor: "a/b" });
  await client.replays.cancel(id);
  assert.deepEqual(requests, [
    ["POST", "/v3/sessions/ticket/runs/run_1/replay", body],
    ["GET", "/v3/replays/evr_1?resultsLimit=1&resultsCursor=a%2Fb", undefined],
    ["POST", "/v3/replays/evr_1/cancel", undefined],
  ]);
});
