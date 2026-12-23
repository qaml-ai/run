import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { fields as cliFields } from "../../packages/cli/src/v3-fields.ts";
import { approveConsent, mcpPost, ORIGIN, pkce, readMcp, registerConsentRequest, startOnboardingStack, teamBrowser, tokenRequest } from "./helpers/onboarding.ts";
import { parseMcpToolResult } from "./helpers/mcp-client.ts";
import { until } from "./helpers/run-report.ts";
import { v3Routes } from "../worker/src/v3-routes.ts";
import { AGENT_PREFIX, STATUS, v3ErrorCode } from "../worker/src/v3/model.ts";

// Check the live schema, including inputs inherited from shared config. Nullable
// selectors can have a union with null instead of a single type.
function inputTypes(schema: unknown): string[] {
  const { type, anyOf } = schema as { type?: string | string[]; anyOf?: unknown[] };
  return anyOf?.flatMap(inputTypes) ?? (Array.isArray(type) ? type : type ? [type] : []);
}

test("hosted MCP separates the v3 agent and session catalog from v2", async (t) => {
  const signer = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  const stack = await startOnboardingStack(t, { vars: {
    WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...signer, kid: "test" }), WAG_ISSUER_BASE_URL: "https://run.example.test/v2",
  } });
  const browser = teamBrowser(stack);
  assert.equal((await browser.password("signup", "mcp-v3@example.org")).status, 201);
  const minted = await browser.call("/console/v2/tokens", { name: "catalog" });
  assert.equal(minted.status, 201);
  const { token } = await minted.json<{ token: string }>();
  const rpc = (path: string, method: string, params = {}, bearer = token) =>
    mcpPost(stack, bearer, { jsonrpc: "2.0", id: 1, method, params }, { path });
  const tools = async (path: string) => (await readMcp(await rpc(path, "tools/list"))).result.tools as
    { name: string; inputSchema: { required?: string[]; properties: Record<string, unknown> } }[];
  const call = async (name: string, args: Record<string, unknown>, bearer = token) =>
    parseMcpToolResult(await readMcp(await rpc("/v3/mcp", "tools/call", { name, arguments: args }, bearer)));

  // Full tools/list snapshots, including order, schemas, annotations and descriptions.
  for (const path of ["/mcp", "/v2/mcp"]) {
    const list = await tools(path);
    assert.equal(list.length, 112);
    assert.equal(createHash("sha256").update(JSON.stringify(list)).digest("hex"),
      "9b59c2febd8edc8dc8dae23bf4e3c4e60314b10805386c606d89a2c1412af898", path);
  }
  const catalog = await tools("/v3/mcp");
  assert.deepEqual(catalog.map(tool => tool.name).sort(), Object.keys(v3Routes).sort());
  for (const [name, [, path]] of Object.entries(v3Routes)) {
    const tool = catalog.find(item => item.name === name)!;
    const params = new Set(Array.from(path.matchAll(/:(\w+)/g), m => m[1]!));
    for (const param of params) {
      assert.ok(tool.inputSchema.required?.includes(param), `${name} must accept ${param}`);
    }
    const fields = tool.inputSchema.properties;
    for (const [field, schema] of Object.entries(fields)) {
      if (params.has(field)) continue; // Required positionals in the CLI.
      if (field === "confirm" && ["create_webhook", "update_webhook", "delete_webhook", "put_credential", "delete_credential"].includes(name)) continue; // --yes
      if (name === "get_run" && field === "by") continue; // Flat REST lookups discard by. Use sessions get-run.
      const kind = cliFields[name]?.[field];
      const label = `Missing or incompatible CLI flag for ${name}.${field}`;
      assert.ok(kind, label);
      const types = inputTypes(schema).filter(type => type !== "null");
      if (types.length === 1) {
        switch (types[0]) {
          case "boolean": assert.equal(kind, "boolean", label); break;
          case "array": assert.ok(kind === "list" || kind === "json", label); break;
          case "object": assert.equal(kind, "json", label); break;
          case "number": case "integer": assert.ok(kind === "number" || kind === "integer", label); break;
          case "string": assert.ok(kind === "text" || kind === "json", label); break;
        }
      }
    }
    if (name === "list_sessions") assert.ok("state" in fields && !("status" in fields));
    if (["create_agent", "replace_agent", "update_agent", "create_session", "update_session_config"].includes(name)) {
      const sandbox = (fields.sandbox as { anyOf: any[] }).anyOf.find(s => s.type === "object");
      const size = sandbox.properties.instanceType;
      const variants = size.anyOf.flatMap((v: any) => v.anyOf ?? [v]);
      assert.deepEqual(variants.find((v: any) => v.type === "string").enum,
        ["standard-1", "standard-2", "standard-3", "standard-4"], name);
      assert.ok(variants.some((v: any) => v.type === "null"), name);
      const custom = variants.find((v: any) => v.type === "object");
      assert.equal(custom.additionalProperties, false);
      assert.deepEqual(custom.required, ["vcpu", "memoryMib", "diskMb"]);
      assert.deepEqual(custom.properties, {
        vcpu: { type: "number", minimum: 0.0625, maximum: 8 },
        memoryMib: { type: "integer", minimum: 256, maximum: 24576 },
        diskMb: { type: "integer", minimum: 2000, maximum: 40000 },
      }, name);
    }
    if (name === "list_runs" || name === "summarize_runs") {
      for (const field of ["agent", "agentId", "agentSlug", "status", "personId", "handedOff"]) assert.ok(field in fields, name + "." + field);
    }
  }

  assert.equal((await stack.ingress("/v3/models")).status, 401);
  const filters = "provider=openai&keyScope=research&limit=1";
  const readModels = async (query: string) => (await stack.api(token, "/v3/models?" + query)).json<any>();
  assert.deepEqual((await readModels(filters)).models, []);
  const modelPage = await readModels(filters + "&include=unavailable");
  const v2 = await (await stack.api(token, "/v2/models?" + filters + "&available=false")).json<any>();
  assert.deepEqual(modelPage.models, v2.models);
  assert.equal(modelPage.nextCursor, "1");
  assert.equal(modelPage.defaultModel, v2.defaultModel);
  assert.equal(modelPage.total, v2.total);
  const [model] = modelPage.models;
  assert.equal(model.unavailableReason, "scope_excludes_platform");
  const detail = "/v3/models/" + encodeURIComponent(model.id);
  assert.equal((await stack.ingress(detail)).status, 401);
  assert.equal((await stack.api(token, "/v3/models/missing")).status, 404);
  const single = await (await stack.api(token, detail + "?keyScope=research")).json<any>();
  assert.equal(single.id, model.id);
  assert.equal(single.unavailableReason, model.unavailableReason);
  assert.deepEqual((await call("get_model", { id: model.id, keyScope: "research" })).json, single);
  const next = await call("list_models", {
    provider: "openai", available: false, keyScope: "research", limit: 1, cursor: modelPage.nextCursor, detail: false,
  });
  assert.notEqual(next.json.models[0].id, model.id);
  assert.equal(next.json.models[0].maxTokens, undefined);
  const match = await readModels(filters + "&available=false&q=" + encodeURIComponent(model.id) + "&reasoning=" + model.reasoning);
  assert.deepEqual(match.models, [model]);
  for (const invalid of ["limit=0", "reasoning=no", "detail=no", "cursor=bad"]) {
    assert.equal((await stack.api(token, "/v3/models?" + invalid)).status, 400, invalid);
  }

  const resource = `${ORIGIN}/v3/mcp`;
  const denied = await stack.ingress("/v3/mcp", { method: "POST" });
  assert.equal(denied.status, 401);
  const path = "/.well-known/oauth-protected-resource/v3/mcp";
  assert.ok(denied.headers.get("www-authenticate")?.includes(`resource_metadata="${ORIGIN}${path}"`));
  assert.equal((await (await stack.ingress(path)).json<{ resource: string }>()).resource, resource);

  async function grant(target: string, allowCredentials = false, scope = "agents") {
    const url = new URL(await registerConsentRequest(stack), ORIGIN);
    const { verifier, challenge } = pkce();
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("resource", target);
    url.searchParams.set("scope", allowCredentials ? "agents credential:write" : scope);
    const callback = await approveConsent(stack, browser.jar, url.pathname + url.search, { allowCredentials });
    const exchanged = await tokenRequest(stack, {
      grant_type: "authorization_code", client_id: url.searchParams.get("client_id")!,
      code: callback.searchParams.get("code")!, redirect_uri: url.searchParams.get("redirect_uri")!,
      code_verifier: verifier, resource: target,
    });
    assert.equal(exchanged.status, 200);
    assert.equal(exchanged.body.scope.split(" ").includes("credential:write"), allowCredentials);
    return exchanged.body.access_token as string;
  }
  const oauth = await grant(resource);
  assert.deepEqual((await call("get_model", { id: model.id, keyScope: "research" }, oauth)).json, single);
  // Default consent covers plain configurations, including literal percent signs in slugs and keys.
  const slug = "50%off";
  const plain = await call("create_agent", { slug }, oauth);
  assert.equal(plain.isError, false, plain.json.error?.code);
  assert.equal((await call("get_agent", { agent: slug }, oauth)).json.id, plain.json.id);
  assert.equal((await call("update_agent", { agent: slug, name: "Sale" }, oauth)).json.name, "Sale");
  assert.equal((await call("replace_agent", { agent: slug, instructions: "Hello" }, oauth)).json.id, plain.json.id);
  const inline = await call("create_session", { key: slug }, oauth);
  assert.equal(inline.isError, false, inline.json.error?.code);
  assert.ok(!inline.text.includes("agt_tok_"));
  assert.equal((await call("get_session", { session: slug }, oauth)).json.id, inline.json.id);
  assert.equal((await call("delete_agent", { agent: slug }, oauth)).json.deleted, true);
  const scoped = await browser.call("/console/v2/tokens", { name: "session-only", scopes: ["mcp", "agent:*"] });
  assert.equal(scoped.status, 201);
  const key = (await scoped.json<{ token: string }>()).token;
  assert.equal((await stack.api(key, "/v3/models")).status, 403);
  assert.equal((await call("get_model", { id: model.id }, key)).json.error.code, "forbidden");
  assert.equal((await call("create_agent", { slug: "forbidden" }, key)).json.error.code, "forbidden");
  const agent = await call("create_agent", { slug: "helper", name: "Support", instructions: "Answer briefly.", handoffTools: ["transfer"] });
  assert.equal(agent.isError, false, agent.json.error?.code);
  assert.ok(agent.json.id.startsWith(AGENT_PREFIX));
  function checkAgent(record: Record<string, unknown>) {
    assert.equal(record.agent, "helper");
    assert.equal(record.agentId, agent.json.id);
    assert.equal(record.agentName, "Support");
  }
  const creation = { key: "help", agent: agent.json.id };
  const session = await call("create_session", creation, oauth);
  assert.equal(session.isError, false, session.json.error?.code);
  assert.deepEqual(session.json.handoffTools, ["transfer"]);
  assert.match(session.json.id, /^agt_/);
  assert.ok(!session.text.includes("agt_tok_"));
  const retry = await call("create_session", creation, oauth);
  assert.equal(retry.json.id, session.json.id);
  const read = await call("get_session", { session: session.json.id }, oauth);
  assert.equal(read.json.id, session.json.id, read.json.error?.code);
  assert.equal(read.json.status, "idle");
  await t.test("v3 workflow tools operate on the same session by ID and key", async () => {
    const input = { session: "help", code: "await wf.sleep(60000)", wait: false, budgetUsd: 1 };
    assert.equal((await call("start_workflow", input, key)).json.error.code, "forbidden");
    for (const [name, args] of [["start_workflow", input], ["start_workflow_entry", { code: input.code, budgetUsd: 1 }]] as const) {
      assert.equal((await call(name, { ...args, validateOny: true })).isError, true);
      assert.equal((await call(name, { ...args, requestId: "a", idempotencyKey: "b" })).json.error.code, "invalid_request");
      const check = await call(name, { ...args, validateOnly: true });
      assert.equal(check.json.valid, true, check.json.error?.code);
      assert.equal(check.json.plan.budget.required, true);
      assert.equal(check.json.plan.budget.maxUsd, 50);
    }
    assert.equal((await call("get_session", { session: "workflow-host" })).json.error.code, "session_not_found");
    assert.deepEqual((await call("list_workflows", { session: "help" })).json.workflows, []);
    const started = await call("start_workflow", { ...input, requestId: "retry" });
    assert.equal(started.isError, false, started.json.error?.code);
    const target = { session: session.json.id, workflowId: started.json.workflowId };
    const read = await until(async () => (await call("get_workflow", target)).json, w => w.status === "parked", "parked");
    const retried = await call("start_workflow", { ...input, idempotencyKey: "retry" });
    assert.equal(retried.json.workflowId, target.workflowId);
    assert.equal((await call("resume_workflow", { ...target, budgetUsd: 51 })).isError, true);
    assert.equal((await call("resume_workflow", { ...target, budgetUsd: null })).json.error.code, "budget_required");
    assert.equal((await call("cancel_workflow", { ...target, extra: true })).isError, true);
    const list = await call("list_workflows", { session: "help", limit: 1, status: "parked" });
    assert.equal(list.json.workflows[0].workflowId, read.workflowId);
    assert.equal((await call("resume_workflow", { ...target, budgetUsd: null }, oauth)).json.error.code, "budget_required");
    assert.equal((await call("resume_workflow", { ...target, budgetUsd: 2 })).json.workflowId, target.workflowId);
    assert.equal((await call("cancel_workflow", target)).json.status, "stopped");
  });
  const preview = await call("reset_session_models", { ids: [session.json.id], dryRun: true }, oauth);
  assert.equal(preview.json.skips[0].reason, "already_default");
  const page = await call("list_sessions", { agent: "helper", state: STATUS.idle, cursor: null, limit: null }, oauth);
  assert.equal(page.json.sessions[0].id, session.json.id);
  for (const record of [session.json, retry.json, read.json, page.json.sessions[0]]) {
    assert.equal(record.state, STATUS.idle);
    checkAgent(record);
  }
  assert.deepEqual((await call("list_sessions", { state: STATUS.waiting }, oauth)).json.sessions, []);
  assert.equal((await call("list_sessions", { agent: "helper" })).json.sessions[0].id, session.json.id);
  for (const [name, args] of [
    ["reset_session_models", { modelDiffers: true }],
    ["update_session_config", { session: "help", instructions: "Denied" }],
    ["list_sessions", { agent: "helper" }], ["get_session", { session: "help" }],
    ["send_message", { session: inline.json.id, prompt: "denied" }], ["list_runs", {}],
  ] as const) assert.equal((await call(name, args, key)).json.error.code, "forbidden", name);
  const upload = { session: "help", files: [{ name: "a.csv", text: "one,two", contentType: "text/csv" }] };
  assert.equal((await call("upload_files", upload, key)).json.error.code, "forbidden");
  const mcpOnly = await grant(resource, false, "mcp");
  assert.equal((await call("upload_files", upload, mcpOnly)).json.error.code, "forbidden");
  for (const files of [[], Array(21).fill(upload.files[0]), [{ name: "empty" }], [{ ...upload.files[0], base64: "YQ==" }]]) {
    assert.equal((await call("upload_files", { ...upload, files }, oauth)).isError, true);
  }
  const uploaded = await call("upload_files", upload, oauth);
  assert.equal(uploaded.isError, false, uploaded.json.error?.code);
  assert.equal(uploaded.json.files[0].contentType, "text/csv");
  const sent = await call("send_message", { session: "help", prompt: "Hello", files: uploaded.json.files, wait: true }, oauth);
  assert.equal(sent.json.status, "completed", sent.json.error?.code);
  const run = await call("get_session_run", { session: "help", runId: sent.json.id, include: "responses" }, oauth);
  assert.equal(run.json.sessionId, session.json.id, run.json.error?.code);
  checkAgent(sent.json);
  checkAgent(run.json);
  assert.equal(typeof run.json.usage.activeMs, "number");
  assert.equal(typeof run.json.totals.activeTimeUsd, "number");
  assert.ok(!("sessionMs" in run.json.usage) && !("sessionTimeUsd" in run.json.totals));
  const replay = await call("replay_run", { session: "help", runId: sent.json.id, turn: 1,
    budget: { maxSpendUsd: 1 }, overrides: { model: "mock/echo" } });
  assert.equal(replay.isError, false, replay.json.error?.code);
  const snapshot = await call("get_replay", { id: replay.json.id, results: false });
  assert.equal(snapshot.json.replay.runId, sent.json.id);
  assert.equal(snapshot.json.results, undefined);
  assert.equal((await call("cancel_replay", { id: replay.json.id })).json.id, replay.json.id);
  const recent = await call("list_session_runs", { session: "help" }, oauth);
  checkAgent(recent.json.runs[0]);
  assert.equal(recent.json.runs[0].id, sent.json.id);
  assert.equal(recent.json.runs[0].runId, sent.json.id);
  const indexed = await until<Record<string, unknown>>(async () => {
    const result = await call("list_runs", { agentId: agent.json.id, status: "completed" }, oauth);
    assert.equal(result.isError, false, result.json.error?.code);
    return result.json.runs[0];
  }, Boolean, "completed run indexed by agent ID");
  checkAgent(indexed);
  assert.equal(indexed.title, "Hello");
  assert.deepEqual((await call("get_run", { runId: sent.json.id }, oauth)).json, {
    ...run.json, scope: { resource: "/v3/runs/:runId", filters: { runId: sent.json.id } },
  });
  assert.equal(indexed.id, sent.json.id);
  assert.equal(indexed.runId, indexed.id);
  assert.equal(indexed.activeMs, run.json.usage.activeMs);
  for (const filter of [{ agent: "helper" }, { agentSlug: "helper" }, { agentId: agent.json.id }]) {
    const summary = await call("summarize_runs", { ...filter, groupBy: "session" }, oauth);
    assert.equal(summary.json.groups[0].sessionKey, "help");
  }
  const pasted = await call("send_message", { session: "help", prompt: "0123456789abcdef01", wait: true }, oauth);
  assert.equal(pasted.json.status, "completed", pasted.json.error?.code);
  assert.equal((await call("get_run", { runId: pasted.json.id }, oauth)).json.title, null);
  const oauthFork = await call("fork_session", { session: "help", key: "oauth-copy", forkRepo: false }, oauth);
  assert.equal(oauthFork.isError, false, oauthFork.json.error?.code);
  assert.ok(!oauthFork.text.includes("agt_tok_"));
  const fork = await call("fork_session", { session: "help", key: "copy", forkRepo: false });
  assert.equal(fork.isError, false, fork.json.error?.code);
  assert.ok(!fork.text.includes("agt_tok_"));
  // Attaching, copying, replacing or deleting a credential binding takes explicit consent.
  const credential = "catalog-credential";
  assert.equal((await stack.api(token, "/v2/credentials/" + credential, {
    method: "PUT", body: { value: crypto.randomUUID(), envName: "CATALOG_KEY", allowedHosts: ["api.example.com"] },
  })).status, 201);
  const credentials = [{ credential }];
  const mcpServers = [{ name: "catalog", url: "https://api.example.com/mcp", auth: { type: "credential", credential } }];
  const writer = await grant(resource, true);
  const forbidden = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args, oauth);
    assert.equal(result.json.error?.code, "forbidden", name);
  };
  const secret = crypto.randomUUID();
  const source = await call("create_agent", { slug: "original", mcpServers: [
    { name: "crm", url: "https://crm.example/mcp", headers: { Authorization: secret } },
  ] }, writer);
  assert.ok(!source.text.includes(secret));
  const copy = { secretsFrom: source.json.id, mcpServers: source.json.config.mcpServers };
  assert.equal(copy.mcpServers[0].headers.Authorization, "***");
  // Ordinary edits may retain this agent's inline headers without cross-agent copy consent.
  const edit = { agent: "original", mcpServers: copy.mcpServers };
  const retained = await call("update_agent", edit, oauth);
  assert.equal(retained.isError, false, retained.json.error?.code);
  assert.ok(!retained.text.includes(secret));
  assert.deepEqual(retained.json.config.mcpServers, copy.mcpServers);
  await forbidden("update_agent", { ...edit, secretsFrom: "original" });
  const unrelated = await call("create_agent", { slug: "duplicate", mcpServers: copy.mcpServers }, oauth);
  assert.equal(unrelated.json.error.code, "redacted_value_unmatched");
  await forbidden("create_agent", { ...copy, slug: "duplicate" });
  const duplicate = await call("create_agent", { ...copy, slug: "duplicate" }, writer);
  assert.ok(!duplicate.text.includes(secret));
  assert.deepEqual(duplicate.json.config.mcpServers, copy.mcpServers);
  for (const name of ["replace_agent", "update_agent"]) {
    await forbidden(name, { ...copy, agent: "duplicate" });
    const saved = await call(name, { ...copy, agent: "duplicate", secretsFrom: "original" }, writer);
    assert.deepEqual(saved.json.config.mcpServers, copy.mcpServers);
    assert.ok(!saved.text.includes(secret));
  }
  await forbidden("update_agent", { agent: "duplicate", name: "Rename", secretsFrom: "original" });
  const missing = await call("create_agent", { ...copy, slug: "missing", secretsFrom: "absent" }, writer);
  assert.equal(missing.json.error.code, "agent_not_found");
  const unmatched = await call("create_agent", { ...copy, slug: "unmatched", secretsFrom: "helper" }, writer);
  assert.equal(unmatched.json.error.code, "redacted_value_unmatched");

  for (const name of ["get_me", "get_billing", "get_limits", "get_usage", "list_people", "list_webhooks"]) {
    await forbidden(name, {});
  }
  await forbidden("update_session_config", { session: "help", instructions: "Denied" });
  await forbidden("update_session_config", { session: "help", mcpServers });
  const patched = await call("update_session_config", { session: "help", instructions: "Updated", mcpServers }, writer);
  assert.equal(patched.isError, false, patched.json.error?.code);
  assert.equal(patched.json.id, session.json.id);
  assert.equal(patched.json.instructions, "Updated");
  assert.equal(patched.json.mcpServers[0].name, "catalog");
  assert.equal((await call("get_session", { session: session.json.id })).json.instructions, "Updated");
  await forbidden("create_webhook", { confirm: true, url: "https://hooks.example.org/team" });
  const aws = {
    key: "monitor", awsRoleArn: "arn:aws:iam::123456789012:role/Monitor",
    envName: "AWS_ACCESS_KEY_ID", allowedHosts: ["cloudtrail.us-east-1.amazonaws.com"],
  };
  await forbidden("put_credential", { ...aws, confirm: true });
  await forbidden("get_credential", { key: aws.key });
  await forbidden("delete_credential", { key: aws.key, confirm: true });
  assert.equal((await call("put_credential", aws, writer)).isError, true);
  assert.equal((await call("put_credential", { ...aws, confirm: true, value: "invalid" }, writer)).isError, true);
  const role = await call("put_credential", { ...aws, confirm: true }, writer);
  assert.equal(role.isError, false, role.json.error?.code);
  assert.equal(role.json.awsRoleArn, aws.awsRoleArn);
  assert.equal(role.json.awsOidc.audience, "sts.amazonaws.com");
  assert.ok(role.json.awsOidc.subject && role.json.awsOidc.issuer);
  assert.ok(!("value" in role.json || "sealed" in role.json));
  assert.deepEqual((await call("get_credential", { key: aws.key }, writer)).json.awsOidc, role.json.awsOidc);
  assert.equal((await call("put_credential", { ...aws, allowedHosts: ["guardduty.us-east-1.amazonaws.com"], confirm: true }, writer)).isError, true);
  assert.equal((await call("delete_credential", { key: aws.key }, writer)).isError, true);
  assert.equal((await call("delete_credential", { key: aws.key, confirm: true }, writer)).json.deleted, true);
  // The original hosted credential tool reaches the same store. Recreating the key changes its trust subject.
  const v2Role = parseMcpToolResult(await readMcp(await rpc("/v2/mcp", "tools/call", {
    name: "credentials_write", arguments: { action: "put_credential", ...aws, confirm: true },
  })));
  assert.equal(v2Role.isError, false, v2Role.json.error?.code);
  assert.notEqual(v2Role.json.awsOidc.subject, role.json.awsOidc.subject);
  assert.deepEqual((await call("get_credential", { key: aws.key }, writer)).json.awsOidc, v2Role.json.awsOidc);
  await forbidden("create_agent", { slug: "restricted", credentials });
  await forbidden("create_session", { credentials });
  await forbidden("create_session", { agent: "helper", mcpServers });
  await forbidden("create_session", { githubRepos: [{ repo: "owner/name", credential }] });
  const secured = await call("create_agent", { slug: "restricted", credentials }, writer);
  assert.equal(secured.isError, false, secured.json.error?.code);
  const ref = { agent: secured.json.id };
  assert.equal((await call("create_session", ref, key)).json.error.code, "forbidden");
  await forbidden("create_session", ref);
  await forbidden("delete_agent", ref);
  await forbidden("update_agent", { ...ref, credentials: [] });
  const attached = await call("create_session", { ...ref, key: "attached" }, writer);
  assert.equal(attached.isError, false, attached.json.error?.code);
  assert.ok(!attached.text.includes("agt_tok_"));
  await forbidden("fork_session", { session: attached.json.id });
  const copied = await call("fork_session", { session: attached.json.id, forkRepo: false }, writer);
  assert.equal(copied.isError, false, copied.json.error?.code);
  assert.ok(!copied.text.includes("agt_tok_"));
  assert.equal((await call("replace_agent", { ...ref, mcpServers }, writer)).isError, false);
  await forbidden("create_session", ref);
  await forbidden("replace_agent", { ...ref, instructions: "Omit the MCP binding" });
  await forbidden("delete_agent", ref);
  assert.equal((await call("delete_agent", ref, writer)).json.deleted, true);
  const bySession = await grant(`${ORIGIN}/v2/agents/help/mcp`);
  assert.equal((await rpc("/v3/mcp", "tools/list", {}, bySession)).status, 401);
  assert.equal((await call("get_agent", { agent: ".." })).isError, true);
  assert.equal((await call("get_agent", { agent: "../sessions/help" })).isError, true);
  assert.equal((await call("get_session", { session: "absent" })).json.error.code, v3ErrorCode("agent_not_found"));
  assert.deepEqual(stack.unexpectedOutbound, []);

  await t.test("managed workflow tools validate and use the returned handle", async () => {
    const body = { code: "await wf.sleep(60000)", budgetUsd: 1 };
    assert.equal((await call("validate_workflow", body)).json.valid, true);
    assert.equal((await call("start_workflow_entry", { ...body, budgetUsd: 51 })).isError, true);
    const entry = await call("start_workflow_entry", { ...body, requestId: "retry-managed" }, oauth);
    assert.equal(entry.json.hostCreated, true, entry.json.error?.code);
    const retry = await call("start_workflow_entry", { ...body, requestId: "retry-managed", idempotencyKey: "retry-managed" });
    assert.equal(retry.json.taskId, entry.json.taskId);
    assert.equal(entry.isError, false, entry.json.error?.code);
    const handle = entry.json.taskId;
    const poll = await call("get_workflow_entry", { handle, cursor: 0 });
    assert.equal(poll.json.workflowId, entry.json.workflowId);
    assert.equal((await call("cancel_workflow_entry", { handle }, oauth)).json.cancelled, true);
  });

  await t.test("OAuth can use managed MCP but not managed REST, and large replies keep their handles", async () => {
    const body = { code: 'return "x".repeat(60000)', budgetUsd: 1, waitSeconds: 10 };
    const check = await call("validate_workflow", body, oauth);
    assert.equal(check.json.plan.budget.maxUsd, 50);
    const entry = await call("start_workflow_entry", body, oauth);
    assert.equal(entry.json.status, "completed", entry.json.error?.code);
    assert.ok(entry.json.truncated.result && entry.json.truncated.output);
    const handle = entry.json.taskId;
    const poll = await call("get_workflow_entry", { handle, cursor: 0 }, oauth);
    assert.equal(poll.json.workflowId, entry.json.workflowId);
    assert.equal(poll.json.taskId, handle);
    assert.equal(typeof poll.json.cursor, "number");
    assert.ok(poll.text.length < 40000);
    const session = entry.json.sessionKey;
    const detail = await call("get_workflow", { session, workflowId: entry.json.workflowId }, oauth);
    const only = await call("list_workflows", { session, status: "completed" }, oauth);
    assert.equal(only.json.workflows.length, 1);
    for (const read of [poll, detail, only]) {
      assert.equal(read.json.coverage.truncated, true);
      assert.equal(read.json.nextCursor, null);
      assert.ok((read.json.workflows?.[0] ?? read.json).truncated.result);
    }
    assert.equal((await call("cancel_workflow_entry", { handle }, oauth)).json.cancelled, false);
    assert.equal((await stack.api(oauth, "/v3/workflows/" + encodeURIComponent(handle))).status, 403);
    const list = await call("list_workflows", { session }, oauth);
    assert.equal(list.json.workflows.length, 1);
    assert.equal(list.json.workflows[0].workflowId, entry.json.workflowId);
    assert.ok(list.json.coverage.truncated);
    const next = await call("list_workflows", { session, cursor: list.json.nextCursor }, oauth);
    assert.equal(next.json.nextCursor, null);
    assert.equal(next.json.workflows.length, 1);
    assert.equal(next.json.workflows[0].status, "stopped");
  });

  const review = await call("create_session", {
    key: "review", model: "mock/default", tools: [{
      name: "refund", requiresApproval: true, approvalSummary: "{{summary}}",
      parameters: { type: "object", properties: { summary: { type: "string" } } },
    }],
  });
  assert.equal(review.isError, false, review.json.error?.code);
  const text = 'Refund [CALL:refund {"summary":" Refund $240 "}]';
  const requestId = "review_refund";
  const blocked = await call("send_message", {
    session: "review", actor: "Clara Moss", wait: true, prompt: text, idempotencyKey: requestId,
  });
  assert.equal(blocked.json.status, "input_required", blocked.json.error?.code);
  const prompt = (await call("list_inputs", { session: "review" })).json.runs[0].inputs[0].prompt;
  assert.equal(prompt.summary, "Refund $240");
  assert.deepEqual(prompt.person, { id: "Clara Moss" });
  assert.deepEqual((await call("get_session", { session: "review" })).json.lastRun.inputs[0].prompt, prompt);

  // Retry the same attributed run through hosted per-agent MCP without elicitation.
  const hosted = parseMcpToolResult(await readMcp(await rpc("/v2/agents/review/mcp", "tools/call", {
    name: "message", arguments: { text, requestId },
  })));
  assert.equal(hosted.isError, false, hosted.text);
  assert.match(hosted.text, /Refund \$240 Requested by Clara Moss/);
});
