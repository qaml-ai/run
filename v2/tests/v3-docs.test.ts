import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { docs, openapi, reference } from "../scripts/v3-docs.ts";
import { v3Routes } from "../worker/src/v3-routes.ts";

test("v3 reference and OpenAPI match every REST method and hosted MCP tool", () => {
  const regenerate = "Run node --experimental-strip-types v2/scripts/v3-docs.ts at the repository root";
  assert.equal(readFileSync(new URL("README.md", docs), "utf8"), reference(), regenerate);
  const spec = readFileSync(new URL("openapi.json", docs), "utf8");
  assert.equal(spec, openapi, regenerate);
  const { paths, components } = JSON.parse(spec);
  const { error } = components.schemas.Workflow.properties;
  assert.deepEqual(error.type, ["object", "null"]);
  assert.deepEqual(error.required, ["code", "message"]);
  for (const key of error.required) assert.equal(error.properties[key].type, "string");
  assert.equal(components.schemas.WorkflowEntry.allOf[0].$ref, "#/components/schemas/Workflow");
  for (const [name, [method, route]] of Object.entries(v3Routes)) {
    const path = route.replace(/:(\w+)/g, "{$1}");
    const operation = paths[path][method.toLowerCase()];
    assert.equal(operation.operationId, name);
    if (["start_workflow", "start_workflow_entry", "validate_workflow"].includes(name)) {
      const { notify } = operation.requestBody.content["application/json"].schema.properties;
      assert.deepEqual(notify.type, ["object", "null"]);
      assert.deepEqual(notify.required, ["webhook"]);
    }
    if (name === "start_workflow" || name === "start_workflow_entry") {
      const type = name === "start_workflow" ? "Workflow" : "WorkflowEntry";
      assert.equal(operation.responses["422"].content["application/json"].schema.$ref, "#/components/schemas/" + type);
    }
    if (method === "GET" || name === "query_sql") {
      const { schema } = operation.responses["2XX"].content["application/json"];
      assert.ok(schema.allOf.some((part: { $ref?: string }) => part.$ref === "#/components/schemas/ReadMetadata"), name);
    }
  }
});

test("v3 OpenAPI describes history compaction and one-time workflow schedules", () => {
  const { paths } = JSON.parse(openapi);
  const body = (path: string) => paths["/v3/sessions/{session}/" + path].post.requestBody.content["application/json"].schema;
  const history = body("import-history").properties;
  assert.deepEqual(history.compaction.required, ["id", "upToSeq", "summary", "createdAt"]);
  const schedule = body("schedules");
  assert.deepEqual(schedule.properties.runAt.oneOf.map((s: { type: string }) => s.type), ["string", "number"]);
  assert.deepEqual(schedule.oneOf, [{ required: ["prompt"] }, { required: ["workflow"] }]);
  assert.deepEqual(schedule.properties.workflow.oneOf, [{ required: ["code"] }, { required: ["codeRef"] }]);
});

test("v3 OpenAPI distinguishes session creation, session runs and stateless runs", () => {
  const { paths, components: { schemas } } = JSON.parse(openapi);
  const body = (path: string) => paths["/v3/" + path].post.requestBody.content["application/json"].schema;
  for (const path of ["sessions", "sessions/{session}/messages", "sessions/{session}/runs", "sessions/{session}/inputs/{inputId}", "runs"]) {
    const header = paths["/v3/" + path].post.parameters.find((p: { name: string }) => p.name === "traceparent");
    assert.equal(header?.in, path === "runs" ? undefined : "header", path);
    assert.ok(!body(path).properties.traceparent, path);
  }
  const session = body("sessions").properties;
  const start = body("sessions/{session}/runs");
  assert.deepEqual(body("sessions/{session}/messages"), start);
  assert.deepEqual(start.required, ["prompt"]);
  assert.deepEqual(start.properties.files.items.required, ["path", "commit", "contentType"]);
  const once = body("runs");
  assert.deepEqual(once.required, ["input"]);
  for (const field of ["maxSteps", "admission", "outputSchema", "spendLimitUsd", "runLimits"]) {
    assert.ok(session[field] && start.properties[field] && once.properties[field], field);
  }
  for (const field of ["files", "whileRunning", "notify", "verify", "outcome", "browserCredentials", "outputSchemaRetries"]) {
    assert.ok(start.properties[field] && !once.properties[field], field);
  }
  for (const field of ["definition", "modelNeedsChoosing", "outputSchemaRetries", "egressSecrets"]) assert.ok(!session[field], field);
  for (const field of ["origin", "channelWatch", "images"]) assert.ok(!start.properties[field], field);
  assert.ok(once.properties.images);
  assert.ok(once.properties.tools.items.properties.url);
  assert.ok(session.tools.items.properties.approvalSummary);
  assert.ok(session.mcpServers.items.properties.auth);
  assert.ok(!session.mcpServers.items.properties.vaultOAuth && !session.mcpServers.items.properties.vaultWag);
  assert.ok(session.browser.properties.maxSessions && session.sandbox.properties.buildContext);
  assert.deepEqual(session.delegate.properties.defaultBranch.enum, ["new", "shared", null]);
  assert.ok(!session.sandbox.properties.packages.properties.gem);
  assert.ok(start.properties.browserCredentials.items.properties.cookies.anyOf.some((s: { type: string }) => s.type === "string"));
  const trial = schemas.Replay.properties.results.items.properties;
  assert.ok(trial.metrics.properties.durationMs && trial.replay.properties.divergence);
  for (const field of ["output", "error", "queuedAt", "queuePosition", "startedAt", "endedAt", "replayPoints"]) {
    assert.ok(schemas.Run.properties[field], field);
  }
  for (const field of ["firstToolMs", "firstTokenMs", "activeMs", "vmMs"]) {
    assert.ok(schemas.Run.properties.usage.properties[field] && schemas.IndexedRun.properties[field], field);
  }
  assert.equal(schemas.Run.properties.inputs.items.$ref, "#/components/schemas/Input");
  const input = schemas.Input.properties;
  assert.ok(input.toolCallId && input.waitId && input.workflowId);
  assert.deepEqual(input.prompt.oneOf[1].properties.person.required, ["id"]);
  const replay = body("sessions/{session}/runs/{runId}/replay");
  assert.deepEqual(replay.required, ["budget"]);
  assert.deepEqual(replay.properties.budget.required, ["maxSpendUsd"]);
  assert.equal(replay.properties.budget.properties.maxSpendUsd.exclusiveMinimum, 0);
  assert.deepEqual(replay.oneOf, [{ required: ["turn"] }, { required: ["atSeq"] }]);
});

test("v3 agent and session schemas expose bounded custom Cloudflare sizes and the effective size", () => {
  const { paths, components: { schemas } } = JSON.parse(openapi);
  const ref = { $ref: "#/components/schemas/SandboxInstanceType" };
  const session = paths["/v3/sessions"].post.requestBody.content["application/json"].schema.properties;
  const patch = paths["/v3/sessions/{session}/config"].patch.requestBody.content["application/json"].schema.properties;
  for (const config of [session, patch, schemas.AgentConfig.properties]) {
    assert.deepEqual(config.sandbox.properties.instanceType.oneOf, [ref, { type: "null" }]);
  }
  assert.deepEqual(schemas.Session.properties.sandbox.properties.instanceType, ref);
  const [named, custom] = schemas.SandboxInstanceType.oneOf;
  assert.deepEqual(named.enum, ["standard-1", "standard-2", "standard-3", "standard-4"]);
  assert.equal(custom.type, "object");
  assert.equal(custom.additionalProperties, false);
  assert.deepEqual(custom.required, ["vcpu", "memoryMib", "diskMb"]);
  assert.deepEqual(custom.properties, {
    vcpu: { type: "number", minimum: 0.0625, maximum: 8 },
    memoryMib: { type: "integer", minimum: 256, maximum: 24576 },
    diskMb: { type: "integer", minimum: 2000, maximum: 40000 },
  });
});

test("v3 agent writes and reads share defaults and exclude session-only inputs", () => {
  const { paths, components: { schemas } } = JSON.parse(openapi);
  const session = paths["/v3/sessions"].post.requestBody.content["application/json"].schema.properties;
  const config = schemas.AgentConfig.properties;
  assert.equal(schemas.Agent.properties.config.$ref, "#/components/schemas/AgentConfig");
  for (const field of ["skills", "sandbox", "workspace", "keyScope", "runLimits", "browser", "credentials"]) {
    assert.ok(config[field], field);
    assert.deepEqual(config[field], session[field]);
  }
  for (const field of ["githubRepos", "prompt", "idempotencyKey", "maxSteps", "wait"]) {
    assert.ok(session[field] && !config[field], field);
  }
  const agent = paths["/v3/agents/{agent}"];
  for (const op of [paths["/v3/agents"].post, agent.put, agent.patch]) {
    const body = op.requestBody.content["application/json"].schema;
    const { slug, name, config: nested, ...flat } = body.properties;
    assert.ok(slug && name && op.requestBody.required);
    assert.deepEqual(body.required, op.operationId === "create_agent" ? ["slug"] : undefined);
    assert.deepEqual(flat, config);
    assert.deepEqual(nested, schemas.Agent.properties.config);
    assert.deepEqual(body.if.required, ["config"]);
    assert.deepEqual(body.then.propertyNames.enum, ["slug", "name", "config"]);
    assert.ok(op.parameters.some((p: { name: string; in: string }) => p.name === "secretsFrom" && p.in === "query"));
  }
});

test("v3 OpenAPI includes optional REST inputs on the routes that honor them", () => {
  const { paths } = JSON.parse(openapi);
  const body = (path: string, method = "post") =>
    paths["/v3/" + path][method].requestBody.content["application/json"].schema;
  const model = body("sessions/{session}/model", "patch");
  assert.deepEqual(model.required, ["model", "expectedModel"]);
  assert.deepEqual(model.properties.keyScope.type, ["string", "null"]);
  assert.deepEqual(body("sessions/{session}/fork").properties.toolIdentity.required, ["subject"]);
  assert.ok(body("sessions/{session}/workflows").properties.notifyOnComplete);
  assert.ok(!body("workflows").properties.notifyOnComplete);
  const params = (path: string, method = "get") =>
    paths["/v3/" + path][method].parameters.map((p: { name: string }) => p.name);
  assert.ok(params("credentials/{key}", "put").includes("If-None-Match"));
  assert.ok(params("sessions/{session}/runs/{runId}/calls").includes("by"));
  assert.ok(!params("runs/{runId}/calls").includes("by"));
  assert.ok(params("events").includes("userId"));
  for (const path of ["runs", "runs/summary"]) {
    for (const name of ["user", "userFirstSeenSince", "userFirstSeenUntil"]) assert.ok(params(path).includes(name));
  }
});
