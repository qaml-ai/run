// The Alchemy side of the providers: diff decisions, secrets as Redacted, adoption gated with Unowned, and API errors
// as tagged failures, by calling each provider service the way Alchemy's engine does, against the in-memory camelRun.
// Needs the package's dependencies (alchemy, effect): `npm install` in this directory first.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
  fromClient,
  Schedule,
  ScheduleProvider,
  Session,
  type SessionAttributes,
  type SessionProps,
  SessionProvider,
  Token,
  TokenProvider,
  Webhook,
  type WebhookProps,
  WebhookProvider,
} from "../src/index.ts";
import { FakeCamelRun } from "./fake-camelrun.ts";

// What the engine passes besides props and attributes; the providers only use `session.note`.
const engine = (id: string) =>
  ({ id, fqn: id, instanceId: `ins_${id}`, bindings: [], oldBindings: [], newBindings: [], session: { note: () => Effect.void } }) as any;

function harness() {
  const api = new FakeCamelRun();
  const client = fromClient(api.client());
  const layer = Layer.mergeAll(SessionProvider(), TokenProvider(), WebhookProvider(), ScheduleProvider()).pipe(Layer.provideMerge(client));
  const run = <A, E>(effect: Effect.Effect<A, E, any>) => Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E, never>);
  const exit = <A, E>(effect: Effect.Effect<A, E, any>) => Effect.runPromiseExit(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E, never>);
  return { api, run, exit };
}

describe("CamelRun.Session provider", () => {
  const props: SessionProps = {
    key: "support",
    instructions: "Answer support questions.",
    mcpServers: [{ name: "docs", url: "https://mcp.example.com/mcp", headers: { Authorization: Redacted.make("Bearer docs-token") } }],
  };

  it("sends secret headers in the clear to camelRun, and returns the agent token as a Redacted", async () => {
    const { api, run } = harness();
    const attrs = (await run(
      Effect.gen(function* () {
        const svc = yield* Session.Provider;
        return yield* svc.reconcile({ ...engine("support"), news: props, olds: undefined, output: undefined });
      }),
    )) as SessionAttributes;
    assert.equal(api.writes()[0]!.body?.mcpServers[0].headers.Authorization, "Bearer docs-token");
    assert.ok(Redacted.isRedacted(attrs.agentToken));
    assert.equal(Redacted.value(attrs.agentToken!), `agt_tok_${attrs.id}`);
    assert.equal(String(attrs.agentToken), "<redacted>");
  });

  it("plans a replace for a new key and an update for anything else", async () => {
    const { run } = harness();
    const diff = (news: SessionProps) =>
      run(
        Effect.gen(function* () {
          const svc = yield* Session.Provider;
          return yield* svc.diff!({ ...engine("support"), olds: props, news, output: undefined });
        }),
      );
    assert.deepEqual(await diff({ ...props, key: "support-v2" }), { action: "replace" });
    assert.equal(await diff({ ...props, instructions: "Be brief." }), undefined);
  });

  it("reads a session it has no state for as Unowned, so a deploy needs --adopt to take it over", async () => {
    const { run } = harness();
    const read = await run(
      Effect.gen(function* () {
        const svc = yield* Session.Provider;
        yield* svc.reconcile({ ...engine("support"), news: props, olds: undefined, output: undefined });
        return yield* svc.read!({ ...engine("support"), olds: props, output: undefined });
      }),
    );
    assert.ok(read);
    assert.equal(Unowned.is(read), true);
  });

  it("fails with the API's error code when the key already exists", async () => {
    const { exit } = harness();
    const result = await exit(
      Effect.gen(function* () {
        const svc = yield* Session.Provider;
        yield* svc.reconcile({ ...engine("a"), news: props, olds: undefined, output: undefined });
        return yield* svc.reconcile({ ...engine("b"), news: props, olds: undefined, output: undefined });
      }),
    );
    assert.ok(Exit.isFailure(result));
    const error = Cause.squash(result.cause) as { _tag?: string; code?: string; status?: number; message?: string };
    assert.equal(error._tag, "CamelRunApiError");
    assert.equal(error.code, "agent_exists");
    assert.equal(error.status, 412);
    assert.match(error.message ?? "", /^Creating session support: agent_exists: /);
  });

  it("destroy waits for the deletion", async () => {
    const { api, run } = harness();
    api.deletionPolls = 0;
    await run(
      Effect.gen(function* () {
        const svc = yield* Session.Provider;
        const output = yield* svc.reconcile({ ...engine("support"), news: props, olds: undefined, output: undefined });
        yield* svc.delete({ ...engine("support"), olds: props, output });
      }),
    );
    assert.equal(api.agents.size, 0);
  });
});

describe("CamelRun.Webhook provider", () => {
  it("replaces when the Redacted secret changes", async () => {
    const { run } = harness();
    const olds: WebhookProps = { url: "https://hooks.example.com", secret: Redacted.make("s1") };
    const diff = (news: WebhookProps) =>
      run(
        Effect.gen(function* () {
          const svc = yield* Webhook.Provider;
          return yield* svc.diff!({ ...engine("events"), olds, news, output: undefined });
        }),
      );
    assert.deepEqual(await diff({ ...olds, secret: Redacted.make("s2") }), { action: "replace" });
    assert.equal(await diff({ ...olds, secret: Redacted.make("s1"), url: "https://other.example.com" }), undefined);
  });
});

describe("CamelRun.Token provider", () => {
  it("returns the key's secret once, as a Redacted, and replaces on new scopes", async () => {
    const { run } = harness();
    const result = await run(
      Effect.gen(function* () {
        const svc = yield* Token.Provider;
        const attrs = yield* svc.reconcile({ ...engine("dashboard"), news: { name: "dashboard" }, olds: undefined, output: undefined });
        const diff = yield* svc.diff!({ ...engine("dashboard"), olds: { name: "dashboard" }, news: { name: "dashboard", scopes: ["agent:read"] }, output: attrs });
        return { attrs, diff };
      }),
    );
    assert.match(Redacted.value(result.attrs.token!), /^cr_live_secret_/);
    assert.deepEqual(result.diff, { action: "replace" });
  });
});

describe("CamelRun.Schedule provider", () => {
  it("upserts the same schedule on update", async () => {
    const { api, run } = harness();
    await run(
      Effect.gen(function* () {
        const sessions = yield* Session.Provider;
        const schedules = yield* Schedule.Provider;
        const s = yield* sessions.reconcile({ ...engine("support"), news: { key: "support" }, olds: undefined, output: undefined });
        const news = { agent: s.id, prompt: "Summarize.", cron: "0 9 * * 1-5" };
        const v1 = yield* schedules.reconcile({ ...engine("daily"), news, olds: undefined, output: undefined });
        yield* schedules.reconcile({ ...engine("daily"), news: { ...news, prompt: "Summarize today." }, olds: news, output: v1 });
      }),
    );
    const [only] = [...api.schedules.values()];
    assert.equal(only!.size, 1);
    assert.equal([...only!.values()][0]!.prompt, "Summarize today.");
  });
});
