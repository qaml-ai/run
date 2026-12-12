import assert from "node:assert/strict";
import { test } from "node:test";
import { telegramAgent } from "./helpers/telegram-agent.ts";

/**
 * #1388: a channel answers as an agent you already have. Telegram end to end in workerd against a stub Bot API: the
 * channel names `agent`, every conversation goes to that one agent, its config is never re-applied, it gets the
 * channel binding, the rules (owner-only or confirmed named senders, not with a definition, not http, one channel per
 * agent) refuse explicitly,
 * `agent: null` goes back to a definition, and deleting the agent turns the channel off with a reason.
 */

const ADMIN = "channel-existing-agent-admin";
const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";

test("channels: answer as an existing agent", { timeout: 180_000 }, async t => {
  const { calls, request, json, refused, waitFor, sentTexts, tgUpdate } = await telegramAgent(
    t, "channel-existing-agent", "channel-existing-agent-vault-32-bytes", [TG_TOKEN],
  );
  const tenant = await json(await request("/v2/tenants", "POST", { name: "Existing agent", initialCreditsUsd: 5 }, { "X-Admin-Key": ADMIN }), 201);
  const auth = { Authorization: `Bearer ${tenant.apiKey}` };
  await json(await request("/v2/definitions/asker", "PUT", { model: "mock/echo", instructions: "Channel definition." }, auth));
  const triage = await json(await request("/v2/agents/support-triage", "PUT", { model: "mock/echo", instructions: "You are support-triage." }, auth), 201);
  const triageId: string = triage.id;
  assert.match(triageId, /^agt_/);
  const agentView = async (key: string) => json(await request(`/v2/agents/${key}`, "GET", undefined, auth));
  const runsOf = async (key: string) => (await json(await request(`/v2/agents/${key}/runs`, "GET", undefined, auth))).runs as any[];

  await t.test("the rules refuse explicitly", async () => {
    const tgBody = { kind: "telegram", credentials: { botToken: TG_TOKEN } };
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "support-triage", access: { mode: "anyone", confirm: true } }, auth), 400, "agent_needs_owner_only");
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "support-triage", access: { mode: "allowlist", allow: ["7"] } }, auth), 400, "confirmation_required");
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "support-triage", definition: "asker" }, auth), 400, "invalid_request");
    await refused(await request("/v2/channels", "POST", { kind: "http", scope: "user", agent: "support-triage" }, auth), 400, "invalid_request");
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "no-such-agent" }, auth), 404, "agent_not_found");
    assert.equal((await json(await request("/v2/channels", "GET", undefined, auth))).channels.length, 0, "a refused create leaves no channel");
  });

  let tg: any;
  let secret = "";
  await t.test("a Telegram channel answers as support-triage, which keeps its own config", async () => {
    tg = await json(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN }, agent: "support-triage" }, auth), 201);
    assert.equal(tg.agent, triageId);
    assert.equal(tg.definition, null);
    assert.equal(tg.access.mode, "owner");
    secret = calls.filter(call => call.path === "tg:setWebhook").at(-1)!.body.secret_token;
    const bound = await agentView("support-triage");
    assert.deepEqual((bound.config ?? bound).channel, { id: tg.id, kind: "telegram" }, "the agent got its channel binding");
    assert.equal((bound.config ?? bound).instructions, "You are support-triage.");

    // Owner-only until paired, as every channel.
    assert.equal((await tgUpdate(tg.id, secret, 77, 77, "stranger")).status, 200);
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, `/start ${tg.pairingCode}`)).status, 200);
    await waitFor("paired", () => sentTexts(42).find(text => text.includes("Paired")));

    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "hello from my phone")).status, 200);
    await waitFor("reply from the existing agent", () => sentTexts(42).find(text => text.includes("hello from my phone")));
    // The owner's group chat is another conversation: the same agent answers there too.
    assert.equal((await tgUpdate(tg.id, secret, -500, 42, "@camel_test_bot hello from the group")).status, 200);
    await waitFor("group reply from the same agent", () => sentTexts(-500).find(text => text.includes("hello from the group")), 20_000);
    assert.equal((await runsOf("support-triage")).length, 2);
    const agents = (await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[];
    assert.deepEqual(agents.map(agent => agent.key).sort(), ["support-triage"], "no channel agent was made");
    const after = await agentView("support-triage");
    assert.equal((after.config ?? after).instructions, "You are support-triage.", "the channel never re-applied a config");
    assert.equal(sentTexts(77).length, 0);
  });

  await t.test("an API run on the agent doesn't post into the channel", async () => {
    const before = calls.filter(call => call.path === "tg:sendMessage").length;
    const run = await json(await request("/v2/agents/support-triage/runs", "POST", { prompt: "an API question", wait: true }, auth));
    assert.equal(run.status, "completed");
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(calls.filter(call => call.path === "tg:sendMessage").length, before);
  });

  await t.test("one channel per agent, and an answering channel stays owner-only", async () => {
    const webhooks = calls.filter(call => call.path === "tg:setWebhook").length;
    await refused(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN }, agent: "support-triage" }, auth), 409, "agent_on_another_channel");
    assert.equal(calls.filter(call => call.path === "tg:setWebhook").length, webhooks, "refused before the bot's webhook was moved");
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { mode: "anyone", confirm: true } }, auth), 400, "agent_needs_owner_only");
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { definition: "asker" }, auth), 400, "invalid_request");
  });

  await t.test("agent: null goes back to a definition and lets the agent go", async () => {
    const back = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: null, definition: "asker" }, auth));
    assert.equal(back.agent, undefined);
    assert.equal(back.definition, "asker");
    const freed = await agentView("support-triage");
    assert.equal((freed.config ?? freed).channel, undefined, "the binding was taken back");
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "now the definition")).status, 200);
    await waitFor("a channel agent answers", async () => ((await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[]).some(agent => agent.key.startsWith("ch_")));
    // And back to the agent.
    const again = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: triageId }, auth));
    assert.equal(again.agent, triageId);
    assert.equal(again.definition, null);
  });

  await t.test("deleting the agent turns the channel off and says why; nothing stands in", async () => {
    const accepted = await request("/v2/agents/support-triage", "DELETE", undefined, auth);
    assert.equal(accepted.status, 202);
    const deletion = (await accepted.json()) as { statusUrl: string };
    // Off as the deletion begins, before it finishes.
    const view = await json(await request(`/v2/channels/${tg.id}`, "GET", undefined, auth));
    assert.equal(view.status, "disabled");
    assert.equal(view.statusReason, "agent_deleted");
    await waitFor("the deletion finishes", async () => (await json(await request(deletion.statusUrl, "GET", undefined, auth))).status === "deleted");
    const before = ((await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[]).length;
    // The ChannelDO's own copy may still say active: its next message finds the agent gone and turns it off too.
    await tgUpdate(tg.id, secret, 42, 42, "anyone there?");
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(((await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[]).length, before, "no stand-in agent");
    await refused(await request(`/v2/channels/${tg.id}/test`, "POST", { text: "hi" }, auth), 409, "agent_deleted");
  });
});
