import { createHash, webcrypto } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Channel, ChannelEvent, ChannelUndeliveredPart } from "@/lib/api";
import {
  activityRows, rowAgentKey, slackAppMade, slackChannelMessageSeen, slackRejectingSignature, type ActivityRow,
} from "@/lib/channel-activity";

// The console tests run in jsdom, which doesn't implement SubtleCrypto.
beforeAll(() => vi.stubGlobal("crypto", webcrypto));
afterAll(() => vi.unstubAllGlobals());

const channel: Channel = {
  id: "team/channel-1", adapter: "telegram", kind: "telegram", name: "test",
  createdAt: 0, definition: null, outboundUrl: null, webhookUrl: "",
};

function event(id: number, type: string, outcome: string, fields: Partial<ChannelEvent> = {}): ChannelEvent {
  return { id, at: id * 1000, type, outcome, eventId: null, conversation: null, detail: null, ...fields };
}

function received(id: number, conversation = "42", detail = "message") {
  return event(id, "inbound", "received", { eventId: `tg:${id}`, conversation, detail });
}

function started(id: number, eventId = "tg:1", runId = "run_a", conversation = "42") {
  return event(id, "turn", "run_started", { eventId, conversation, detail: `${runId}:running` });
}

function send(id: number, outcome = "sent", conversation = "42", detail = "send:text") {
  return event(id, "outbound", outcome, { conversation, detail });
}

function part(runId: string | null, error = "unknown conversation"): ChannelUndeliveredPart {
  return { id: 1, runId, conversation: "42|topic", state: "failed", attempts: 3, error, createdAt: 2000 };
}

function rows(events: ChannelEvent[], parts: ChannelUndeliveredPart[] = []) {
  return activityRows(channel, events, parts);
}

function expectedKey(key: string) {
  const readable = key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
  return `ch_team_channel-1_${readable}_${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
}

describe("activityRows", () => {
  it("folds a shuffled Telegram conversation into one delivered message", () => {
    const events = [
      send(4), started(2), event(5, "inbound", "duplicate", { eventId: "tg:1" }),
      received(1), event(3, "turn", "completed", { detail: "run_a" }),
    ];
    expect(rows(events)).toEqual([{
      kind: "message", key: "m:1", at: 1000, eventId: "tg:1", conversation: "42", runId: "run_a",
      outcome: "delivered", detail: null, sent: 1, undelivered: 0, undeliveredState: null, attempts: null,
    }]);
    expect(events.map(e => e.id)).toEqual([4, 2, 5, 1, 3]);
  });

  it("counts sent and undelivered parts and preserves the last failure", () => {
    const events = [
      received(1), started(2), send(3, "failed", "42", "first failure"), send(4, "retry"),
      send(5, "uncertain", "42", "connection lost"), send(6), event(7, "turn", "completed", { detail: "run_a" }),
    ];
    expect(rows(events, [part("run_a")])).toMatchObject([{
      outcome: "not_delivered", sent: 1, undelivered: 2, attempts: 3, detail: "connection lost",
    }]);
    expect(rows([received(1), send(2, "failed", "42", "blocked")])).toMatchObject([{
      outcome: "not_delivered", detail: "blocked", undelivered: 1, attempts: null,
    }]);
  });

  it("uses the outbox run id even when another message has since arrived in the conversation", () => {
    expect(rows([started(1), received(2)], [part(null), part("other"), part("run_a")])).toMatchObject([
      { key: "m:2", outcome: "received", attempts: null, undelivered: 0 },
      { key: "m:1", runId: "run_a", outcome: "not_delivered", detail: "unknown conversation", attempts: 3, undelivered: 1 },
    ]);
  });

  it("matches interleaved run events by id and outbound events by canonical conversation", () => {
    expect(rows([
      received(1, "alias"), received(2, "other"), started(3, "tg:2", "run_b", "other"), started(4),
      send(5, "sent", "alias"), send(6), event(7, "turn", "failed", { detail: "run_b:error:timeout" }),
      send(8, "sent", "other"), event(9, "turn", "completed", { detail: "missing" }),
    ])).toMatchObject([
      { eventId: "tg:2", conversation: "other", outcome: "run_failed", detail: "error:timeout", sent: 1 },
      { eventId: "tg:1", conversation: "42", outcome: "delivered", sent: 1 },
    ]);
  });

  it("delivers the first Telegram DM's reply while the second DM is still running", () => {
    const events = [
      received(1), started(2), received(6), started(7, "tg:6", "run_b"),
      event(22, "turn", "completed", { detail: "run_a" }), send(23),
    ];
    expect(rows(events)).toMatchObject([
      { runId: "run_b", outcome: "running", sent: 0 },
      { runId: "run_a", outcome: "delivered", sent: 1 },
    ]);
    expect(rows([...events, event(24, "turn", "completed", { detail: "run_b" }), send(25)])).toMatchObject([
      { runId: "run_b", outcome: "delivered", sent: 1 },
      { runId: "run_a", outcome: "delivered", sent: 1 },
    ]);
  });

  it("attaches the rate limit notice to the decision even when another DM arrived later", () => {
    expect(rows([
      received(1), received(2), started(3, "tg:2", "run_b"),
      event(4, "inbound", "rate_limited", { eventId: "tg:1", conversation: "42", detail: "s1m" }), send(5),
    ])).toMatchObject([
      { runId: "run_b", outcome: "running", sent: 0 },
      { eventId: "tg:1", outcome: "over_limit", sent: 1 },
    ]);
  });

  it.each([
    event(6, "turn", "failed", { detail: "run_a:timeout" }),
    event(6, "turn", "failed", { eventId: "tg:1", detail: "quota: exhausted" }),
    event(6, "turn", "cancelled", { detail: "run_a" }),
    event(6, "turn", "empty_reply", { detail: "run_a" }),
  ])("matches a send to the latest turn ending ($outcome, $detail) when both DMs have ended", ending => {
    expect(rows([
      received(1), started(2), received(3), started(4, "tg:3", "run_b"),
      event(5, "turn", "completed", { detail: "run_b" }), ending, send(7),
    ])).toMatchObject([
      { runId: "run_b", outcome: "replying", sent: 0 },
      { runId: "run_a", sent: 1 },
    ]);
  });

  it.each([
    ["completed", "replying"], ["failed", "run_failed"], ["cancelled", "no_reply"],
    ["input_required", "needs_input"], ["empty_reply", "no_reply"], ["unknown_run", "running"],
  ])("handles a turn notification of %s", (notification, outcome) => {
    expect(rows([started(1), event(2, "turn", notification, { detail: "run_a:code" })])).toMatchObject([
      { runId: "run_a", outcome, detail: notification === "failed" ? "code" : null },
    ]);
  });

  it("keeps an empty reply when the run subsequently logs completion", () => {
    expect(rows([
      started(1), event(2, "turn", "empty_reply", { detail: "run_a" }),
      event(3, "turn", "completed", { detail: "run_a" }), send(4),
    ])).toMatchObject([{ outcome: "no_reply", sent: 1 }]);
  });

  it("counts a question card and keeps needs_input until the next turn event", () => {
    const waiting = [started(1), send(2), event(3, "turn", "input_required", { at: 2000, detail: "run_a:approval" })];
    expect(rows(waiting)).toMatchObject([{ outcome: "needs_input", sent: 1 }]);
    const withCard = [...waiting, { ...send(4, "sent", "42", "send:card"), at: 2000 }];
    expect(rows(withCard)).toMatchObject([{ outcome: "needs_input", sent: 2 }]);
    const resumed = [...withCard, event(5, "turn", "completed", { detail: "run_a" })];
    expect(rows(resumed)).toMatchObject([{ outcome: "replying", sent: 2 }]);
    expect(rows([...resumed, send(6)])).toMatchObject([{ outcome: "delivered", sent: 3 }]);
    expect(rows([...withCard, event(5, "turn", "cancelled", { detail: "run_a" })])).toMatchObject([{ outcome: "no_reply", sent: 2 }]);
    expect(rows([...withCard, event(5, "turn", "failed", { detail: "run_a:timeout" }), send(6)])).toMatchObject([
      { outcome: "run_failed", detail: "timeout", sent: 3 },
    ]);
  });

  it("keeps a question with its run when another DM arrives before the card", () => {
    const events = [
      received(1), started(2), received(3), started(4, "tg:3", "run_b"),
      event(5, "turn", "input_required", { detail: "run_a:question" }), send(6, "sent", "42", "send:card"),
      event(7, "turn", "completed", { detail: "run_a" }),
    ];
    expect(rows(events)).toMatchObject([
      { runId: "run_b", outcome: "running", sent: 0 },
      { runId: "run_a", outcome: "replying", sent: 1 },
    ]);
  });

  it("counts a question that failed to send while the run still needs input", () => {
    const waiting = [started(1), event(2, "turn", "input_required", { detail: "run_a:question" })];
    expect(rows([...waiting, send(3, "failed")])).toMatchObject([{ outcome: "needs_input", undelivered: 1 }]);
    expect(rows(waiting, [part("run_a")])).toMatchObject([{ outcome: "needs_input", undelivered: 1, attempts: 3 }]);
  });

  it("keeps access, rate limit and context decisions when the log starts after receipt", () => {
    expect(rows([
      event(1, "inbound", "access_denied", { eventId: "a", detail: "not_on_allowlist" }),
      event(2, "inbound", "context_note", { eventId: "b", conversation: "C5" }),
      event(3, "inbound", "rate_limited", { eventId: "c", conversation: "42", detail: "s1m" }),
      send(4), event(5, "turn", "failed", { eventId: "d", detail: "quota: exhausted" }),
    ])).toMatchObject([
      { eventId: "d", outcome: "run_failed", detail: "quota: exhausted" },
      { eventId: "c", outcome: "over_limit", detail: "s1m", sent: 1 },
      { eventId: "b", outcome: "context", detail: null, conversation: "C5" },
      { eventId: "a", outcome: "not_allowed", detail: "not_on_allowlist" },
    ]);
  });

  it("drops ignored traffic and keeps an old received message pending", () => {
    const ignored = [
      ["inbound", "duplicate"], ["pairing", "code_issued"], ["handshake", "answered"], ["inbound", "something_new"],
      ["adapter", "error"], ["stream", "started"], ["typing", "failed"], ["action", "ignored"], ["input", "failed"],
      ["channel", "status_sync_failed"], ["turn", "retry"], ["file_in", "failed"], ["unknown", "sent"],
    ].map(([type, outcome], i) => event(i + 10, type, outcome, { eventId: "orphan" }));
    expect(rows([
      received(1), received(2), event(3, "inbound", "dropped", { eventId: "tg:2", detail: "not_addressed" }),
      ...ignored, event(1000, "inbound", "received"),
    ])).toMatchObject([{ key: "m:1", outcome: "received", detail: null }]);
  });

  it("groups pairing attempts and absorbs their outbound notices", () => {
    expect(rows([
      received(1), received(2, "42", "command"), event(3, "pairing", "paired", { eventId: "tg:2", conversation: "42" }),
      send(4), received(5), event(6, "pairing", "no_match", { eventId: "tg:5" }),
      event(7, "inbound", "access_denied", { eventId: "tg:5", detail: "not_paired" }),
      event(8, "pairing", "rejected", { eventId: "unverified", detail: "unverified_sender" }),
    ])).toMatchObject([
      { kind: "pairing", at: 8000, result: "unverified", conversation: null },
      { kind: "message", at: 5000, outcome: "not_allowed", detail: "not_paired", conversation: "42" },
      { kind: "pairing", at: 2000, result: "paired", conversation: "42" },
      { kind: "message", at: 1000, outcome: "received", sent: 0 },
    ]);
  });

  it("treats an email titled 'Start onboarding' as a message when it starts a run", () => {
    const email = { ...channel, adapter: "email" as const };
    const fields = { eventId: "mail-1", conversation: "sender@example.org" };
    expect(activityRows(email, [
      event(1, "inbound", "received", { ...fields, detail: "message" }),
      event(2, "pairing", "no_match", { eventId: fields.eventId }),
      started(3, fields.eventId, "run_mail", fields.conversation),
      event(4, "turn", "completed", { detail: "run_mail" }), send(5, "sent", fields.conversation),
    ], [])).toMatchObject([{ kind: "message", runId: "run_mail", outcome: "delivered", sent: 1 }]);
  });

  it("shows a wrong code when only a different message carries on", () => {
    expect(rows([
      received(1, "42", "command"), event(2, "pairing", "no_match", { eventId: "tg:1" }),
      received(3), started(4, "tg:3", "run_b"),
    ])).toMatchObject([
      { kind: "message", outcome: "running" },
      { kind: "pairing", result: "wrong_code", conversation: "42" },
    ]);
  });

  it("shows answered and refused actions and text answers, and omits unresolved actions", () => {
    expect(rows([
      received(1, "42", "action"), event(2, "input", "answered", { eventId: "tg:1" }),
      received(3, "42", "action"), event(4, "inbound", "access_denied", { eventId: "tg:3" }),
      received(5, "42", "action"), event(6, "action", "denied", { eventId: "tg:5" }),
      received(7), event(8, "input", "answered", { eventId: "tg:7" }),
      received(9, "42", "action"), event(10, "action", "ignored", { eventId: "tg:9" }),
    ])).toMatchObject([
      { kind: "answer", at: 7000, result: "answered" }, { kind: "answer", at: 5000, result: "refused" },
      { kind: "answer", at: 3000, result: "refused" }, { kind: "answer", at: 1000, result: "answered" },
    ]);
  });

  it("attributes sends to the newest eligible conversation row at the time of the send", () => {
    const queued = (id: number) => event(id, "proactive", "queued", { conversation: "42", detail: "1 parts" });
    expect(rows([
      send(1), received(2), queued(3), { ...send(4), at: 2500 }, send(5, "uncertain", "42", "timeout"),
      send(6), queued(7), send(8), queued(9), send(10, "retry"),
    ])).toMatchObject([
      { kind: "proactive", outcome: "queued" }, { kind: "proactive", outcome: "delivered", detail: null },
      { kind: "proactive", outcome: "not_delivered", detail: "timeout" }, { kind: "message", sent: 1, outcome: "delivered" },
    ]);
  });

  it.each([
    ["completed", "answered"], ["failed", "run_failed"], ["cancelled", "no_reply"],
    ["queued", "started"], ["running", "started"], ["input_required", "started"],
  ])("parses HTTP status %s and derives the legacy agent from the logged conversation", async (status, outcome) => {
    const http: Channel = { ...channel, adapter: "http", scope: "shared" };
    const [row] = activityRows(http, [
      event(1, "inbound", "run_started", { eventId: "delivery", conversation: "u_a/b", detail: status }),
    ], []);
    expect(row).toMatchObject({ kind: "message", runId: null, outcome, detail: status });
    expect(await rowAgentKey(http, row)).toBe("ch_team_channel-1_u_a_b");
  });

  it("shows started for an HTTP ?stream=1 request with only a queued run in the log", () => {
    expect(activityRows({ ...channel, adapter: "http" }, [
      event(1, "inbound", "run_started", { conversation: "shared", detail: "queued" }),
    ], [])).toMatchObject([{ kind: "message", outcome: "started", detail: "queued" }]);
  });

  it("keeps rejections separate even without a delivery id, and records HTTP failures", () => {
    expect(rows([
      event(1, "inbound", "rejected", { detail: "invalid_signature" }),
      event(2, "inbound", "rejected", { eventId: "x", detail: "disabled:off" }),
      event(3, "inbound", "failed", { eventId: "x", detail: "error" }),
      event(4, "inbound", "failed"),
    ])).toMatchObject([
      { outcome: "run_failed", eventId: null }, { outcome: "run_failed", detail: "error" }, { outcome: "refused", detail: "disabled:off" },
      { outcome: "refused", detail: "invalid_signature", eventId: null },
    ]);
  });

  it("shows HTTP requests sent without an Idempotency-Key, one row each", async () => {
    const http: Channel = { ...channel, adapter: "http", scope: "user" };
    const list = activityRows(http, [
      event(1, "inbound", "run_started", { conversation: "u_ada", detail: "completed" }),
      event(2, "inbound", "run_started", { conversation: "u_ada", detail: "completed" }),
    ], []);
    expect(list).toMatchObject([{ key: "m:2", outcome: "answered" }, { key: "m:1", outcome: "answered" }]);
    expect(await rowAgentKey(http, list[0]!)).toBe("ch_team_channel-1_u_ada");
  });

  it("parses console test runs and uses the same test agent for every adapter", async () => {
    const [row, malformed, missing] = rows([
      event(1, "test", "failed"), event(2, "test", "running", { detail: "run_b:10ms extra" }),
      event(3, "test", "completed", { detail: "run_a:12ms" }),
    ]);
    expect(row).toEqual({ kind: "test", key: "t:3", at: 3000, status: "completed", runId: "run_a", ms: 12 });
    expect(malformed).toMatchObject({ runId: "run_b", ms: null });
    expect(missing).toMatchObject({ runId: null, ms: null });
    expect(await rowAgentKey(channel, row)).toBe(expectedKey("console-test"));
    expect(await rowAgentKey({ ...channel, adapter: undefined }, row)).toBe(expectedKey("console-test"));
  });

  it("labels settings changes using consecutive config statuses and intervening disconnects", () => {
    const config = (id: number, status: string) => event(id, "config", "updated", { detail: `status=${status}` });
    const events = [
      config(1, "pending_credentials"), config(2, "active"), config(3, "disabled"), config(4, "active"),
      config(5, "disabled"), event(6, "channel", "disabled", { detail: "credential_revoked" }),
      config(7, "active"), config(8, "active"),
    ];
    expect(rows(events.reverse()).reverse()).toMatchObject([
      { change: "added", detail: "pending_credentials" }, { change: "connected", detail: "active" },
      { change: "turned_off" }, { change: "turned_on" }, { change: "turned_off" },
      { change: "disconnected", detail: "credential_revoked" }, { change: "reconnected" }, { change: "changed" },
    ]);
    expect(rows([config(120, "active")])).toMatchObject([{ change: "added" }]);
    expect(rows([config(121, "active")])).toMatchObject([{ change: "changed" }]);
  });

  it("sorts by arrival time and uses the last attached event id to break ties", () => {
    expect(rows([
      received(1), { ...received(2, "other"), at: 1000 }, started(3), send(4), received(5),
      event(6, "inbound", "duplicate", { eventId: "tg:2" }),
    ]).map(row => row.key)).toEqual(["m:5", "m:1", "m:2"]);
  });

  it("uses timestamps to order tied ids and gives each row a stable key", () => {
    const events = [
      { ...received(1), eventId: "b", at: 3000 }, { ...started(1), at: 2000 }, received(1),
      { ...send(1), at: 1500 },
    ];
    const result = rows(events);
    expect(result).toMatchObject([
      { eventId: "b", at: 3000, outcome: "received" },
      { eventId: "tg:1", at: 1000, runId: "run_a", outcome: "delivered" },
    ]);
    expect(new Set(result.map(row => row.key)).size).toBe(2);
    expect(rows(events.reverse())).toEqual(result);
  });
});

describe("Slack setup", () => {
  it("reports a bad signature until a later receipt or turn start, in any log order", () => {
    const rejected = event(3, "inbound", "rejected", { detail: "invalid_signature" });
    const unrelated = [send(8), event(9, "inbound", "rejected", { detail: "pending_credentials" })];
    expect(slackRejectingSignature([])).toBe(false);
    expect(slackRejectingSignature(unrelated)).toBe(false);
    expect(slackRejectingSignature([...unrelated, rejected, received(1)])).toBe(true);
    expect(slackRejectingSignature([received(4), rejected, ...unrelated])).toBe(false);
    expect(slackRejectingSignature([rejected, ...unrelated, started(5)])).toBe(false);
  });

  it.each(["received", "context_note", "access_denied", "rate_limited", "run_started"])("detects %s in C and G channels", outcome => {
    for (const conversation of ["C1", "G2"]) {
      expect(slackChannelMessageSeen([event(1, "inbound", outcome, { conversation })])).toBe(true);
    }
    expect(slackChannelMessageSeen([event(1, "inbound", outcome, { conversation: "D1" })])).toBe(false);
  });

  it("ignores other traffic and checks Slack's request URL handshake independently", () => {
    const events = [send(1, "sent", "C1"), event(2, "inbound", "dropped", { conversation: "C1" }), event(3, "input", "answered")];
    expect(slackChannelMessageSeen(events)).toBe(false);
    expect(slackAppMade([...events, event(4, "handshake", "failed")])).toBe(false);
    expect(slackAppMade([...events, event(5, "handshake", "answered")])).toBe(true);
  });

  it("recognizes Slack's turn start when the original receipt is outside the window", () => {
    expect(slackChannelMessageSeen([started(1, "slack:C12:3.4", "run_c", "C12")])).toBe(true);
    expect(slackChannelMessageSeen([started(1, "slack:D12:3.4", "run_d", "D12")])).toBe(false);
  });
});

describe("rowAgentKey", () => {
  const emailId = `${"long.".repeat(12)}é@example.org`;
  const cases: [Channel["adapter"], Channel["scope"], string, string | undefined][] = [
    ["slack", "shared", "C1", "s"], ["telegram", "chat", "-10042", "c:-10042"], ["slack", "chat", "C1", "c:C1"],
    ["telegram", "user", "42", "u:42"], ["telegram", "user", "-42", undefined], ["slack", "user", "D1", undefined],
    ["email", "user", emailId, undefined], ["telegram", undefined, "42", "t:42:-"],
    ["telegram", "thread", "-42", "t:-42:-"], ["telegram", "thread", "-10042", undefined],
    ["telegram", "thread", "0", undefined], ["telegram", "user", "42x", undefined],
    ["slack", undefined, "D1", undefined], ["slack", "chat", "D1", "c:D1"],
    ["slack", "shared", "D1", "s"], ["slack", "thread", "C1", undefined], ["slack", "thread", "G1", undefined],
    ["email", "thread", emailId, `t:${emailId}:-`], ["telegram", "key", "42", undefined],
  ];
  it.each(cases)("derives the key for %s scope %s conversation %s", async (adapter, scope, conversation, key) => {
    const [row] = rows([received(1, conversation)]);
    expect(await rowAgentKey({ ...channel, adapter, scope }, row)).toBe(key === undefined ? undefined : expectedKey(key));
  });

  it("leaves the agent unknown for a Slack DM run whose thread is missing from the log", async () => {
    const slack: Channel = { ...channel, adapter: "slack", scope: "thread" };
    const [row] = activityRows(slack, [started(1, "slack:D12:3.4", "run_d", "D12")], []);
    expect(await rowAgentKey(slack, row)).toBeUndefined();
  });

  it("sanitises and truncates the thread for a channel without an adapter", async () => {
    const [row] = rows([received(1, `a/b:${"x".repeat(100)}`)]);
    expect(await rowAgentKey({ ...channel, adapter: undefined }, row)).toBe(`ch_team_channel-1_a_b_${"x".repeat(60)}`);
  });

  it("shows a forwarding confirmation with its address and numeric code only (#1420)", async () => {
    const mail: Channel = { ...channel, adapter: "email", kind: "email" };
    const detail = (fields: Record<string, unknown>) => JSON.stringify(fields);
    const [real, empty, hostile] = activityRows(mail, [
      event(1, "adapter", "forwarding_confirmation", { detail: detail({ provider: "gmail", address: "maya@gmail.com", code: "123456789" }) }),
      event(2, "adapter", "forwarding_confirmation", { detail: detail({ provider: "gmail" }) }),
      event(3, "adapter", "forwarding_confirmation", { detail: detail({ provider: "gmail", address: "<a href=x>", code: "https://evil.example" }) }),
    ], []).reverse();
    expect(real).toMatchObject({ kind: "forwarding", provider: "gmail", address: "maya@gmail.com", code: "123456789" });
    expect(empty).toMatchObject({ kind: "forwarding", address: null, code: null });
    expect(hostile).toMatchObject({ kind: "forwarding", address: null, code: null });
    expect(await rowAgentKey(mail, real!)).toBeUndefined();
  });

  it("leaves the key unknown for a missing conversation or a row without a run", async () => {
    const others: ActivityRow[] = rows([
      event(1, "inbound", "rejected"), event(2, "input", "answered", { eventId: "a" }),
      event(3, "pairing", "paired", { eventId: "b", conversation: "42" }), event(4, "channel", "disabled"),
      event(5, "proactive", "queued", { conversation: "42" }),
    ]);
    expect(others).toHaveLength(5);
    for (const row of others) {
      expect(await rowAgentKey({ ...channel, scope: "shared" }, row)).toBeUndefined();
      expect(await rowAgentKey({ ...channel, adapter: "http" }, row)).toBeUndefined();
    }
  });
});
