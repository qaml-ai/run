// The provider lifecycle (create, update, replace decisions, read/adopt, delete) of every resource against an in-memory
// camelRun. These run the same functions the Alchemy providers call (src/core), without Alchemy's engine.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as definition from "../src/core/definition.ts";
import * as repo from "../src/core/repo.ts";
import * as schedule from "../src/core/schedule.ts";
import * as session from "../src/core/session.ts";
import * as skill from "../src/core/skill.ts";
import * as token from "../src/core/token.ts";
import * as webhook from "../src/core/webhook.ts";
import { FakeCamelRun } from "./fake-camelrun.ts";

const noSleep = { sleep: async () => {} };

describe("session", () => {
  const props: session.SessionInput = {
    key: "support",
    model: "anthropic/claude-sonnet-5-5",
    instructions: "Answer support questions.",
    builtins: ["files", "web_fetch"],
  };

  it("creates with If-None-Match and keeps the agent token from the upsert", async () => {
    const api = new FakeCamelRun();
    const state = await session.reconcileSession(api.client(), props, undefined);
    const put = api.writes()[0]!;
    assert.equal(put.method, "PUT");
    assert.equal(put.path, "/v2/agents/support");
    assert.equal(put.headers["If-None-Match"], "*");
    assert.equal(state.key, "support");
    assert.match(state.id, /^agt_/);
    assert.equal(state.agentToken, `agt_tok_${state.id}`);
    assert.equal(state.effectiveModel, "anthropic/claude-sonnet-5-5");
  });

  it("sends the API default for every field left out, unless a definition supplies it", () => {
    const body = session.sessionBody(props);
    assert.equal(body.model, "anthropic/claude-sonnet-5-5");
    assert.deepEqual(body.skills, []);
    assert.equal(body.network, null);
    assert.equal(body.spendLimitUsd, 10);
    assert.equal(body.definition, null);
    assert.equal("key" in body, false);

    const fromDefinition = session.sessionBody({ key: "triage-eu", definition: "triage", language: "de" });
    assert.deepEqual(fromDefinition, { definition: "triage", language: "de" });
  });

  it("never adopts an existing key on create", async () => {
    const api = new FakeCamelRun();
    await session.reconcileSession(api.client(), props, undefined);
    await assert.rejects(session.reconcileSession(api.client(), props, undefined), (e: any) => e.code === "agent_exists" && e.status === 412);
  });

  it("updates in place without If-None-Match and keeps the token it already had", async () => {
    const api = new FakeCamelRun();
    const created = await session.reconcileSession(api.client(), props, undefined);
    assert.equal(session.sessionChange(props, { ...props, instructions: "Be brief." }), "update");
    const updated = await session.reconcileSession(api.client(), { ...props, instructions: "Be brief." }, created);
    const put = api.writes()[1]!;
    assert.equal(put.headers["If-None-Match"], undefined);
    assert.equal(put.body?.instructions, "Be brief.");
    assert.equal(updated.id, created.id);
    assert.equal(updated.agentToken, created.agentToken);
  });

  it("replaces on a new key", () => {
    assert.equal(session.sessionChange(props, { ...props, key: "support-v2" }), "replace");
  });

  it("recreates a session deleted outside Alchemy", async () => {
    const api = new FakeCamelRun();
    const created = await session.reconcileSession(api.client(), props, undefined);
    api.agents.clear();
    const again = await session.reconcileSession(api.client(), props, created);
    assert.notEqual(again.id, created.id);
    assert.equal(api.writes().at(-1)!.headers["If-None-Match"], "*");
  });

  it("reads its own session as owned and one it has no state for as not owned", async () => {
    const api = new FakeCamelRun();
    const created = await session.reconcileSession(api.client(), props, undefined);
    const own = await session.readSession(api.client(), "support", created);
    assert.equal(own?.owned, true);
    assert.equal(own?.state.agentToken, created.agentToken);
    const foreign = await session.readSession(api.client(), "support", undefined);
    assert.equal(foreign?.owned, false);
    assert.equal(foreign?.state.agentToken, undefined); // a read never returns the token
    assert.equal(await session.readSession(api.client(), "nope", undefined), undefined);
  });

  it("destroy waits for the asynchronous deletion", async () => {
    const api = new FakeCamelRun();
    api.deletionPolls = 3;
    const created = await session.reconcileSession(api.client(), props, undefined);
    await session.deleteSession(api.client(), created, true, noSleep);
    assert.equal(api.agents.size, 0);
    const del = api.calls.find((c) => c.method === "DELETE")!;
    assert.equal(del.path, `/v2/agents/${created.id}?keepRepo=true`);
    assert.equal(api.calls.filter((c) => c.path.endsWith("/deletion")).length, 4);
  });

  it("destroy fails when camelRun reports the deletion failed, and when it takes too long", async () => {
    const api = new FakeCamelRun();
    const created = await session.reconcileSession(api.client(), props, undefined);
    api.failDeletion = true;
    await assert.rejects(session.deleteSession(api.client(), created, false, noSleep), /failed: storage wipe failed/);

    const slow = new FakeCamelRun();
    slow.deletionPolls = 1_000;
    const s = await session.reconcileSession(slow.client(), props, undefined);
    let t = 0;
    await assert.rejects(
      session.deleteSession(slow.client(), s, false, { sleep: async (ms) => void (t += ms), now: () => t, timeoutMs: 60_000 }),
      /did not finish within 1 minutes/,
    );
  });

  it("destroy of a session that is already gone succeeds", async () => {
    const api = new FakeCamelRun();
    const created = await session.reconcileSession(api.client(), props, undefined);
    api.agents.clear();
    await session.deleteSession(api.client(), created, false, noSleep);
  });
});

describe("definition", () => {
  it("creates with If-None-Match, replaces the whole definition on update, replaces on a new slug", async () => {
    const api = new FakeCamelRun();
    const props = { slug: "triage", instructions: "Sort incoming tickets.", builtins: ["files" as const] };
    const created = await definition.reconcileDefinition(api.client(), props, undefined);
    assert.equal(api.writes()[0]!.headers["If-None-Match"], "*");
    await assert.rejects(definition.reconcileDefinition(api.client(), props, undefined), (e: any) => e.code === "definition_exists");

    await definition.reconcileDefinition(api.client(), { slug: "triage", instructions: "Sort them." }, created);
    assert.deepEqual(api.writes().at(-1)!.body, { instructions: "Sort them." });
    assert.equal(api.writes().at(-1)!.headers["If-None-Match"], undefined);

    assert.equal(definition.definitionChange(props, { ...props, slug: "triage-2" }), "replace");
    assert.equal(definition.definitionChange(props, { ...props, model: "camelrun/fast" }), "update");

    assert.equal((await definition.readDefinition(api.client(), "triage", undefined))?.owned, false);
    await definition.deleteDefinition(api.client(), created);
    await definition.deleteDefinition(api.client(), created); // idempotent
    assert.equal(await definition.readDefinition(api.client(), "triage", created), undefined);
  });
});

describe("skill", () => {
  it("upserts in place and replaces on a new slug", async () => {
    const api = new FakeCamelRun();
    const props = { slug: "camel-bots/sql-storage", markdown: "---\ndescription: SQL\n---\nUse SQL.", files: { "references/sdk.d.ts": "x" } };
    const v1 = await skill.reconcileSkill(api.client(), props, undefined);
    assert.equal(api.writes()[0]!.path, "/v2/skills/camel-bots/sql-storage");
    const v2 = await skill.reconcileSkill(api.client(), { ...props, markdown: "Use SQL carefully." }, v1);
    assert.equal(v2.version, v1.version + 1);
    assert.equal(skill.skillChange(props, { ...props, slug: "sql" }), "replace");
    assert.equal(skill.skillChange(props, { ...props, tags: ["db"] }), "update");
    await skill.deleteSkill(api.client(), v2);
    assert.equal(await skill.readSkill(api.client(), props.slug, v2), undefined);
  });
});

describe("token", () => {
  it("keeps the secret from the create, and any change to name or scopes replaces the key", async () => {
    const api = new FakeCamelRun();
    const props = { name: "dashboard", scopes: ["agent:read", "billing:read"] };
    const created = await token.reconcileToken(api.client(), props, undefined);
    assert.match(created.token!, /^cr_live_secret_/);

    const again = await token.reconcileToken(api.client(), props, created);
    assert.equal(again.token, created.token);
    assert.equal(api.writes().length, 1, "an existing key is not minted again");

    const read = await token.readToken(api.client(), created);
    assert.equal(read?.token, created.token, "the list never returns the secret; state keeps it");
    assert.equal(await token.readToken(api.client(), undefined), undefined, "keys are never adopted by name");

    assert.equal(token.tokenChange(props, { ...props, name: "dash" }), "replace");
    assert.equal(token.tokenChange(props, { ...props, scopes: ["agent:read"] }), "replace");
    assert.equal(token.tokenChange(props, { name: "dashboard" }), "update", "leaving scopes out keeps the key's");

    await token.deleteToken(api.client(), created);
    assert.equal(api.tokens.size, 0);
    await token.deleteToken(api.client(), created);
  });
});

describe("webhook", () => {
  it("patches url, events and enabled in place and replaces on a new secret", async () => {
    const api = new FakeCamelRun();
    const props = { url: "https://hooks.example.com/camelrun", events: ["run.completed", "run.failed"], secret: "s1" };
    const created = await webhook.reconcileWebhook(api.client(), props, undefined);
    assert.equal(created.secret, "s1");
    assert.equal(api.writes()[0]!.body?.secret, "s1");

    const updated = await webhook.reconcileWebhook(api.client(), { ...props, events: ["run.failed"], enabled: false }, created);
    const patch = api.writes().at(-1)!;
    assert.equal(patch.method, "PATCH");
    assert.deepEqual(patch.body, { events: ["run.failed"], enabled: false });
    assert.equal(updated.id, created.id);
    assert.equal(updated.secret, "s1");

    assert.equal(webhook.webhookChange(props, { ...props, secret: "s2" }), "replace");
    assert.equal(webhook.webhookChange(props, { ...props, url: "https://other.example.com" }), "update");

    const generated = await webhook.reconcileWebhook(api.client(), { url: "https://x.example.com" }, undefined);
    assert.match(generated.secret!, /^whsec_/, "a generated secret is kept from the create");
    await webhook.deleteWebhook(api.client(), created);
    assert.equal(await webhook.readWebhook(api.client(), created), undefined);
  });
});

describe("repo", () => {
  it("creates once and replaces on a new name", async () => {
    const api = new FakeCamelRun();
    const created = await repo.reconcileRepo(api.client(), { name: "shared-workspace" }, undefined);
    const again = await repo.reconcileRepo(api.client(), { name: "shared-workspace" }, created);
    assert.equal(again.repoId, created.repoId);
    assert.equal(api.writes().length, 1);
    assert.equal(repo.repoChange({ name: "a" }, { name: "b" }), "replace");
    await repo.deleteRepo(api.client(), created);
    assert.equal(await repo.readRepo(api.client(), created), undefined);
  });
});

describe("schedule", () => {
  it("upserts by schedule id in place, replaces on a new session, and goes away with its session", async () => {
    const api = new FakeCamelRun();
    const s = await session.reconcileSession(api.client(), { key: "support" }, undefined);
    const props: schedule.ScheduleInput = { agent: s.id, prompt: "Summarize yesterday.", cron: "0 9 * * 1-5", timeZone: "America/Chicago" };
    const created = await schedule.reconcileSchedule(api.client(), props, undefined);
    assert.equal(created.id, `${s.id}/${created.scheduleId}`);
    const post = api.writes().at(-1)!;
    assert.equal(post.path, `/v2/agents/${s.id}/schedules`);
    assert.equal(post.body?.cronExpr, "0 9 * * 1-5");
    assert.equal(post.body?.id, undefined);

    const updated = await schedule.reconcileSchedule(api.client(), { ...props, prompt: "Summarize today." }, created);
    assert.equal(api.writes().at(-1)!.body?.id, created.scheduleId, "the update upserts the same schedule");
    assert.equal(updated.scheduleId, created.scheduleId);
    assert.equal(api.schedules.get(s.id)!.size, 1);

    assert.equal(schedule.scheduleChange(props, { ...props, agent: "support" }), "replace", "id to key replaces, like Terraform");
    assert.equal(schedule.scheduleChange(props, { ...props, scheduleId: "sch_custom" }), "replace");
    assert.equal(schedule.scheduleChange(props, { ...props, enabled: false }), "update");
    assert.throws(() => schedule.validateSchedule({ agent: s.id, prompt: "x" }), /at least one of/);

    assert.equal((await schedule.readSchedule(api.client(), updated))?.scheduleId, created.scheduleId);
    await session.deleteSession(api.client(), s, false, noSleep);
    assert.equal(await schedule.readSchedule(api.client(), updated), undefined);
    await schedule.deleteSchedule(api.client(), updated); // the session took it with it
  });
});
