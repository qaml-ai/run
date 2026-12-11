import assert from "node:assert/strict";
import { test } from "node:test";
import { telegramAgent } from "./helpers/telegram-agent.ts";

/**
 * A channel answering as an existing agent may let named senders in (`access.mode` `allowlist`, optional `approvers`),
 * but only with `access.sharedAgent: true`, which confirms they share the agent's memory, files and tools. Telegram end
 * to end in workerd against a stub Bot API: an allowlisted sender reaches the agent, anyone else is refused, a missing
 * confirmation is a 400 (also when an owner-only channel opens up or a shared channel moves to another agent), open
 * access stays refused, and unpairing the owner still works.
 */

const ADMIN = "channel-shared-agent-admin";
const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const TG_TOKEN_2 = "654321:ZZyyXXwwVVuuTTssRRqqPPooNNmmLLkkJJ";

test("channels: named senders share an existing agent", { timeout: 180_000 }, async t => {
  const { calls, request, json, refused, waitFor, sentTexts, tgUpdate } = await telegramAgent(
    t, "channel-shared-agent", "channel-shared-agent-vault-32-bytes!!", [TG_TOKEN, TG_TOKEN_2],
  );
  const tenant = await json(await request("/v2/tenants", "POST", { name: "Shared agent", initialCreditsUsd: 5 }, { "X-Admin-Key": ADMIN }), 201);
  const auth = { Authorization: `Bearer ${tenant.apiKey}` };
  await json(await request("/v2/definitions/asker", "PUT", { model: "mock/echo", instructions: "Channel definition." }, auth));
  const triage = await json(await request("/v2/agents/support-triage", "PUT", { model: "mock/echo", instructions: "You are support-triage." }, auth), 201);
  const triageId: string = triage.id;
  assert.match(triageId, /^agt_/);
  const agentView = async (key: string) => json(await request(`/v2/agents/${key}`, "GET", undefined, auth));
  const runsOf = async (key: string) => (await json(await request(`/v2/agents/${key}/runs`, "GET", undefined, auth))).runs as any[];

  const other = await json(await request("/v2/agents/billing-desk", "PUT", { model: "mock/echo", instructions: "You are billing-desk." }, auth), 201);
  await json(await request("/v2/agents/ops-desk", "PUT", { model: "mock/echo", instructions: "You are ops-desk." }, auth), 201);
  const secretFor = (token: string) => calls.filter(call => call.path === "tg:setWebhook" && call.body.token === token).at(-1)!.body.secret_token as string;
  const tgBody = { kind: "telegram", credentials: { botToken: TG_TOKEN }, agent: "support-triage" };

  await t.test("named senders need access.sharedAgent: true; open access stays refused", async () => {
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "allowlist", allow: ["7"] } }, auth), 400, "confirmation_required");
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "owner", approvers: ["9"] } }, auth), 400, "confirmation_required");
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "anyone", confirm: true, sharedAgent: true } }, auth), 400, "agent_needs_owner_only");
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "allowlist", allow: ["7"], sharedAgent: "yes" } }, auth), 400, "invalid_request");
    await refused(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN }, definition: "asker", access: { mode: "allowlist", allow: ["7"], sharedAgent: true } }, auth), 400, "invalid_request");
    assert.equal((await json(await request("/v2/channels", "GET", undefined, auth))).channels.length, 0, "a refused create leaves no channel");
    assert.equal(calls.filter(call => call.path === "tg:setWebhook").length, 0, "refused before the bot's webhook was set");
  });

  let tg: any;
  let secret = "";
  await t.test("an allowlisted sender reaches the agent; anyone else is refused", async () => {
    tg = await json(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "allowlist", allow: ["7"], approvers: ["9"], sharedAgent: true } }, auth), 201);
    assert.equal(tg.agent, triageId);
    assert.deepEqual({ mode: tg.access.mode, allow: tg.access.allow, approvers: tg.access.approvers }, { mode: "allowlist", allow: ["7"], approvers: ["9"] });
    assert.equal(tg.access.sharedAgent, undefined, "the confirmation is not stored");
    assert.ok(tg.pairingCode, "an allowlist channel still pairs an owner");
    secret = secretFor(TG_TOKEN);
    const bound = await agentView("support-triage");
    assert.deepEqual((bound.config ?? bound).channel, { id: tg.id, kind: "telegram" }, "the agent got its channel binding");

    assert.equal((await tgUpdate(tg.id, secret, 7, 7, "hello from seven")).status, 200);
    await waitFor("reply to the allowlisted sender", () => sentTexts(7).find(text => text.includes("hello from seven")));
    assert.equal((await tgUpdate(tg.id, secret, 8, 8, "hello from eight")).status, 200);
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, `/start ${tg.pairingCode}`)).status, 200);
    await waitFor("paired", () => sentTexts(42).find(text => text.includes("Paired")));
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "hello from the owner")).status, 200);
    await waitFor("reply to the owner", () => sentTexts(42).find(text => text.includes("hello from the owner")));
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(sentTexts(8).length, 0, "a sender not on the list gets nothing");
    const runs = await runsOf("support-triage");
    assert.equal(runs.length, 2, "only the allowlisted sender and the owner reached the agent");
    assert.ok(runs.every((run: any) => !String(run.prompt ?? "").includes("hello from eight")));
    const agents = (await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[];
    assert.deepEqual(agents.map(agent => agent.key).sort(), ["billing-desk", "ops-desk", "support-triage"], "no channel agent was made");
  });

  await t.test("a channel already shared takes more senders without confirming again, never open access", async () => {
    const more = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { allow: ["7", "8"] } }, auth));
    assert.deepEqual(more.access.allow, ["7", "8"]);
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { mode: "anyone", confirm: true, sharedAgent: true } }, auth), 400, "agent_needs_owner_only");
  });

  await t.test("unpairing the owner still works on a shared channel", async () => {
    const unpaired = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { owner: null } }, auth));
    assert.equal(unpaired.access.owner, undefined);
    assert.equal(unpaired.access.mode, "allowlist");
    const view = await json(await request(`/v2/channels/${tg.id}`, "GET", undefined, auth));
    assert.equal(view.summary.paired, false);
    assert.equal(view.access.owner, undefined);
    // 42 was only the owner: not on the list, so no longer let in.
    const before = (await runsOf("support-triage")).length;
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "still the owner?")).status, 200);
    assert.equal((await tgUpdate(tg.id, secret, 8, 8, "eight is listed now")).status, 200);
    await waitFor("reply to the newly listed sender", () => sentTexts(8).find(text => text.includes("eight is listed now")));
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal((await runsOf("support-triage")).length, before + 1);
    assert.equal(sentTexts(42).filter(text => text.includes("still the owner?")).length, 0);
  });

  await t.test("moving a shared channel to another agent asks again", async () => {
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: "billing-desk" }, auth), 400, "confirmation_required");
    assert.equal((await json(await request(`/v2/channels/${tg.id}`, "GET", undefined, auth))).agent, triageId);
    const moved = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: "billing-desk", access: { sharedAgent: true } }, auth));
    assert.equal(moved.agent, other.id);
    // agent: null goes back to a definition; sharedAgent alongside it is refused (there is no agent to share).
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: null, definition: "asker", access: { sharedAgent: true } }, auth), 400, "invalid_request");
  });

  await t.test("an owner-only channel opens to named senders only with the confirmation", async () => {
    const owned = await json(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN_2 }, agent: "ops-desk" }, auth), 201);
    assert.equal(owned.access.mode, "owner");
    await refused(await request(`/v2/channels/${owned.id}`, "PATCH", { access: { mode: "allowlist", allow: ["11"] } }, auth), 400, "confirmation_required");
    const opened = await json(await request(`/v2/channels/${owned.id}`, "PATCH", { access: { mode: "allowlist", allow: ["11"], sharedAgent: true } }, auth));
    assert.equal(opened.access.mode, "allowlist");
    assert.equal((await tgUpdate(owned.id, secretFor(TG_TOKEN_2), 11, 11, "hello from eleven")).status, 200);
    await waitFor("reply on the second bot", () => sentTexts(11).find(text => text.includes("hello from eleven")));
    // Back to owner-only needs nothing.
    const closed = await json(await request(`/v2/channels/${owned.id}`, "PATCH", { access: { mode: "owner", allow: [] } }, auth));
    assert.equal(closed.access.mode, "owner");
  });
});
