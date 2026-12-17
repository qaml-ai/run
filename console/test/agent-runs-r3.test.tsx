import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDetail, RunRecord, StoredMessage } from "@/lib/api";
import { AgentPage } from "@/pages/agent";
import { errorLabel } from "@/pages/agent/errors";
import { firstLine, transcriptsByRun } from "@/pages/agent/run-history";
import { json, pendingRun } from "./agent-fixtures";

// Round 3: Run again from a failed run's sheet (O12), no empty sections on a failed run (O14), and run previews that
// read a leading table as the Agents list does (O16).

const agentUrl = "/console/agents/agt_1";
const agentApi = "/console/v2/agents/agt_1";
const startedAt = Date.parse("2026-11-27T09:00:00Z");
const agent: AgentDetail = {
  id: "agt_1",
  key: "data-janitor",
  tenantId: "tenant_1",
  model: "openai/gpt-5-mini",
  builtins: ["files", "bash"],
  spendLimitUsd: 10,
  instructions: "Clean data.",
  mcpServers: [],
  tools: [],
  status: "idle",
  definition: null,
  repoId: "repo_1",
  lineage: "lin_1",
  branch: "refs/heads/main",
  queue: { mode: "each", windowMs: 0 },
  idleTtlSeconds: 60,
  dreaming: { enabled: false, idleSeconds: 600 },
  activeRunId: null,
  messageCount: 3,
  lastRun: null,
  createdAt: startedAt,
  updatedAt: startedAt,
};

const base: RunRecord = {
  id: "run_x",
  agentId: agent.id,
  actor: "api",
  idempotencyKey: null,
  startedAt,
  endedAt: startedAt + 1000,
  status: "completed",
  text: "",
  output: null,
  batchedInto: null,
  inputs: [],
  toolCalls: [],
  filesChanged: [],
  usage: { inputTokens: 10, outputTokens: 5, costUsd: 0, vmMs: 0 },
  error: null,
};
const failure = { code: "model_error", message: "Upstream model returned 529 overloaded after 3 retries." };
/** Failed, and its prompt (with a file) is in the recent history. */
const failedKnown: RunRecord = { ...base, id: "run_known", startedAt: startedAt + 5000, endedAt: startedAt + 6000, status: "failed", error: failure };
/** Failed long ago: its prompt isn't in the history the page reads. */
const failedOld: RunRecord = { ...base, id: "run_old", startedAt: startedAt - 86_400_000, endedAt: startedAt - 86_399_000, status: "failed", error: failure };
/** A finished run whose reply starts with a table. */
const tableFirst: RunRecord = {
  ...base,
  id: "run_table",
  startedAt: startedAt + 2000,
  endedAt: startedAt + 3000,
  text: "| Queue | Open |\n|---|---|\n| billing | 14 |\n| outage | 3 |\n\nThe security ticket mentions a 2FA bypass.",
};
const attachment = { path: "uploads/leads.csv", commit: "c0ffee", contentType: "text/csv" };
const messages: StoredMessage[] = [
  { seq: 1, runId: tableFirst.id, role: "user", content: { text: "What's the queue look like?" }, tokensEst: 5, createdAt: startedAt + 2000 },
  { seq: 2, runId: tableFirst.id, role: "assistant", content: { text: tableFirst.text }, tokensEst: 20, createdAt: startedAt + 3000 },
  { seq: 3, runId: failedKnown.id, role: "user", content: { text: "Run the same cleanup on leads.csv.", files: [attachment] }, tokensEst: 9, createdAt: startedAt + 5000 },
];

const multiple: RunRecord = { ...base, id: "run_multi", text: "Order confirmed." };
const turnMessages = ([
  ["user", { text: "Check my order" }],
  ["assistant", { toolCalls: [{ id: "aborted", name: "aborted" }] }],
  ["assistant", { text: "Checking the account.", toolCalls: [{ id: "a", name: "customer" }, { id: "b", name: "orders" }] }],
  ["tool", { toolCallId: "b", text: "Order 84" }],
  ["tool", { toolCallId: "a", text: "Sally" }],
  ["assistant", { toolCalls: [{ id: "c/2", name: "verify", args: { id: 84 } }] }],
  ["tool", { toolCallId: "c/2", text: "Timed out", isError: true }],
  ["assistant", { text: multiple.text }],
] as [StoredMessage["role"], StoredMessage["content"]][]).map(([role, content], i) => ({
  seq: i + 20, role, content, createdAt: startedAt + i, runId: multiple.id, tokensEst: 2,
}));

function renderRuns(suffix: string, overrides: Partial<AgentDetail> = {}) {
  history.replaceState(null, "", `${agentUrl}/runs${suffix}`);
  const runs = [failedOld, tableFirst, failedKnown, multiple];
  const historyMessages = [...messages, ...turnMessages];
  if (overrides.lastRun) {
    runs.push(overrides.lastRun);
    historyMessages.push({
      seq: 4, runId: overrides.lastRun.id, role: "user", content: { text: "Review my changes" }, tokensEst: 3, createdAt: overrides.lastRun.startedAt,
    });
  }
  const writes: { method: string; path: string; body: unknown }[] = [];
  let replayStatus = "completed";
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === `${agentApi}/runs/run_table/replay`) return json({ id: "evr_test" });
      if (path === "/console/v2/evals/runs/evr_running/cancel") {
        replayStatus = "cancelled";
        return json({});
      }
      return json({ ...base, id: "run_new", status: "queued" });
    }
    if (path === `${agentApi}/runs/run_archive`) return json({ ...multiple, id: "run_archive", historyAfter: 19 });
    if (path === `${agentApi}/history?after=19&limit=200`) return json({
      messages: [...turnMessages.slice(0, 5), ...Array.from({ length: 195 }, (_, i) => ({
        ...turnMessages[0], seq: 25 + i, role: "system", content: {},
      }))].map(m => ({ ...m, runId: "run_archive" })), nextAfter: 219,
    });
    if (path === `${agentApi}/history?after=219&limit=200`) return json({
      messages: turnMessages.slice(5).map(m => ({ ...m, seq: m.seq + 195, runId: "run_archive" })),
    });
    if (path === agentApi) return json({ ...agent, ...overrides });
    if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs });
    if (path === `${agentApi}/history?before=latest&limit=200`) return json({ messages: historyMessages });
    if (path === "/console/v3/models?limit=100") return json({ models: [{ id: "openai/gpt-5", provider: "openai", modelId: "gpt-5", input: ["text"], available: true, cost: null }], nextCursor: null });
    if (path === `${agentApi}/runs/run_table?include=replayPoints` || path === `${agentApi}/runs/run_multi?include=replayPoints`) return json({ replayPoints: [
      { turn: 1, atSeq: 7, after: "user" }, { turn: 2, atSeq: 10, after: "lookup" },
    ] });
    if (path.startsWith("/console/v2/evals/runs/evr_")) return json({
      status: path.endsWith("running") && replayStatus !== "cancelled" ? "running" : replayStatus,
      replay: { agentId: agent.id, runId: path.endsWith("multi") ? multiple.id : tableFirst.id, turn: 2, original: { text: "Original answer", calls: ["read"] } },
      results: path.endsWith("running") ? [] : [
        { trial: 1, status: "completed", outputExcerpt: "Alternative answer", metrics: { costUsd: 0.01, costPending: true }, replay: { calls: ["read"] } },
        { trial: 2, status: "diverged", metrics: { costUsd: 0.01 }, replay: {
          calls: ["search"], divergence: { turn: 2, expected: ["read"], actual: ["search"], reason: "Different tool calls." },
        } },
      ],
    });
    return json({});
  }));
  render(<AgentPage id="agt_1" />);
  return writes;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

describe("admission queue", () => {
  it.each([
    [{ queuePosition: 3 }, "Queued (#3)…"],
    [{}, "Queued…"],
  ] as const)("shows a queued run with %o", async (position, label) => {
    renderRuns("", { lastRun: { ...base, status: "queued", endedAt: undefined, queuedAt: startedAt, ...position } });
    const row = await screen.findByRole("row", { name: "Open run: Review my changes" });
    expect(within(row).getByText(label)).toBeTruthy();
  });

  it("distinguishes queue expiry from a full queue", () => {
    expect(errorLabel("admission_queue_timeout")).toBe("Queue wait timed out");
    expect(errorLabel("admission_queue_full")).toBe("Queue full");
  });
});

describe("firstLine (O16)", () => {
  it("skips a leading table and reads the prose after it", () => {
    expect(firstLine(tableFirst.text)).toBe("The security ticket mentions a 2FA bypass.");
  });

  it("reads a reply that is only a table as the Agents list does, without pipes", () => {
    const line = firstLine("| Queue | Open |\n|---|---|\n| billing | 14 |");
    expect(line).toBe("Queue Open billing 14");
    expect(line).not.toContain("|");
  });

  it("skips a leading code block too", () => {
    expect(firstLine("```sh\nnpm test\n```\n\nAll 12 tests pass.")).toBe("All 12 tests pass.");
  });

  it("keeps the first line only, without heading or list marks, emphasis or a trailing colon", () => {
    expect(firstLine("# Weekly digest - 2025-W48\n\n## Highlights\n- Signups up 12%")).toBe("Weekly digest - 2025-W48");
    expect(firstLine("Current queue (last 24h):\n\n| Queue | Open |\n|---|---|\n| billing | 14 |")).toBe("Current queue (last 24h)");
    expect(firstLine("1. Classified: `billing`, priority **high**\n2. Drafted a reply")).toBe("Classified: billing, priority high");
    expect(firstLine("> Quoted line\n> more")).toBe("Quoted line");
  });

  it("keeps underscores in names", () => {
    expect(firstLine("The migration drops `rate_limits` without a backfill.")).toBe("The migration drops rate_limits without a backfill.");
  });

  it("is empty for nothing", () => {
    expect(firstLine(undefined)).toBe("");
    expect(firstLine("  \n ")).toBe("");
  });
});

describe("transcriptsByRun", () => {
  it("keeps a prompt's files whole, so the prompt can be sent again with them", () => {
    const transcript = transcriptsByRun(messages).get(failedKnown.id);
    expect(transcript?.prompt).toBe("Run the same cleanup on leads.csv.");
    expect(transcript?.files).toEqual(["uploads/leads.csv"]);
    expect(transcript?.attachments).toEqual([attachment]);
  });
});

describe("Run sheet turns", () => {
  it("opens at the latest decision, folds parallel tools together, and supports sharing an earlier turn", async () => {
    const user = userEvent.setup();
    renderRuns("?run=run_multi");
    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    expect(sheet.getByRole("region", { name: "Turn 3" }).textContent).toContain(multiple.text);
    expect(sheet.queryByText("Check my order")).toBeNull();
    expect(sheet.queryByText("verify")).toBeNull();
    await user.click(sheet.getByRole("button", { name: "Copy link" }));
    expect(await navigator.clipboard.readText()).toBe(location.href + "&turn=3");
    await user.click(sheet.getByRole("button", { name: "+2 earlier turns" }));
    const first = within(sheet.getByRole("region", { name: "Turn 1" }));
    expect(first.getByText("Check my order")).toBeTruthy();
    expect(first.getByText("Checking the account.")).toBeTruthy();
    expect(first.queryByText("aborted")).toBeNull();
    await user.click(first.getByText("customer"));
    expect(await first.findByText("Sally")).toBeTruthy();
    await user.click(first.getByText("orders"));
    expect(await first.findByText("Order 84")).toBeTruthy();
    await user.click(sheet.getByRole("link", { name: "Turn 2" }));
    expect(location.search).toBe("?run=run_multi&turn=2");
    expect(sheet.getByRole("button", { name: "+1 earlier turn" })).toBeTruthy();
    expect(sheet.queryByText("Check my order")).toBeNull();
  });

  it.each(["?run=run_multi&call=c%2F2&issueAt=1", `?run=run_multi&issueAt=${startedAt + 5}`,
    "?run=run_multi&failedTool=verify", "?run=run_archive&turn=2", "?run=run_multi&replay=evr_multi"])("opens the failing or linked turn and keeps the recovery below it (%s)", async suffix => {
    renderRuns(suffix);
    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    await sheet.findByRole("button", { name: "+1 earlier turn" });
    expect(sheet.getAllByRole("region").map(r => r.getAttribute("aria-label"))).toEqual(["Turn 2", "Turn 3"]);
    fireEvent.click(sheet.getByText("verify"));
    expect(await sheet.findByText("Timed out")).toBeTruthy();
  });

  it.each(["0", "2.5", "4", "bad"])("falls back to the latest turn for %s", async turn => {
    renderRuns(`?run=run_multi&turn=${turn}`);
    expect(await screen.findByRole("button", { name: "+2 earlier turns" })).toBeTruthy();
  });

  it("preselects the linked decision for replay", async () => {
    renderRuns("?run=run_multi&turn=2");
    await userEvent.click(await screen.findByRole("button", { name: "Replay from a turn" }));
    expect((await screen.findByLabelText("Start at")).textContent).toContain("Turn 2");
  });
});

describe("Runs tab, round 3", () => {
  it("starts an isolated replay at a server-provided turn and compares each trial with the original", async () => {
    const writes = renderRuns("?run=run_table");
    await userEvent.click(await screen.findByRole("button", { name: "Replay from a turn" }));
    const form = within(await screen.findByRole("dialog", { name: "Replay from a turn" }));
    await userEvent.click(await form.findByLabelText("Start at"));
    await userEvent.click(await screen.findByRole("option", { name: /Turn 2 · after lookup/ }));
    expect(form.queryByLabelText("Instructions")).toBeNull();
    fireEvent.click(form.getByLabelText("Replace recorded instructions"));
    fireEvent.change(form.getByLabelText("Instructions"), { target: { value: "Check before answering." } });
    fireEvent.click(form.getByLabelText("Model"));
    fireEvent.click(await screen.findByRole("option", { name: /gpt-5/ }));
    fireEvent.change(form.getByLabelText("Trials"), { target: { value: "2" } });
    fireEvent.change(form.getByLabelText("Total budget (USD)"), { target: { value: "0.5" } });
    fireEvent.click(form.getByRole("button", { name: /Tools and skills/ }));
    fireEvent.click(form.getByRole("checkbox", { name: /^bash/ }));
    const extra = form.getByLabelText(/Additional overrides/);
    fireEvent.change(extra, { target: { value: "invalid" } });
    fireEvent.click(form.getByRole("button", { name: "Start replay" }));
    expect(await form.findByText(/Enter a JSON object/)).toBeTruthy();
    expect(writes).toEqual([]);
    fireEvent.change(extra, { target: { value: '{"skills":["support"],"tools":[]}' } });
    fireEvent.click(form.getByRole("button", { name: "Start replay" }));
    expect(await screen.findByText("Alternative answer")).toBeTruthy();
    expect(screen.getByText(/Trial 1 · completed · Cost pending/)).toBeTruthy();
    expect(screen.getByText("Original answer")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh costs" })).toBeTruthy();
    expect(screen.getByText(/Different tool calls/)).toBeTruthy();
    expect(screen.getByText(/Turn 2 had no match.*read.*search/)).toBeTruthy();
    expect(location.search).toBe("?run=run_table&turn=2&replay=evr_test");
    expect(screen.getByRole("link", { name: "View turn 2" }).getAttribute("href")).toBe(location.pathname + location.search);
    expect(writes).toEqual([{
      method: "POST", path: `${agentApi}/runs/run_table/replay`,
      body: { turn: 2, trials: 2, tools: "recorded", budget: { maxSpendUsd: 0.5 },
        overrides: { instructions: "Check before answering.", model: "openai/gpt-5", builtins: ["files"], skills: ["support"], tools: [] } },
    }]);
  });

  it("reopens and cancels the replay through its eval run without cancelling the source", async () => {
    const writes = renderRuns("?run=run_table&replay=evr_running");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel replay" }));
    expect(await screen.findByText(/Replay from turn 2 · cancelled/)).toBeTruthy();
    expect(writes).toEqual([{ method: "POST", path: "/console/v2/evals/runs/evr_running/cancel", body: {} }]);
  });

  it("never offers cancellation when the linked replay belongs to a different run", async () => {
    const writes = renderRuns("?run=run_known&replay=evr_running");
    expect(await screen.findByText("This replay belongs to a different run.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel replay" })).toBeNull();
    expect(writes).toEqual([]);
  });

  it("shows a reply that starts with a table without its pipes (O16)", async () => {
    renderRuns("");

    const row = await screen.findByRole("row", { name: "Open run: What's the queue look like?" });
    expect(within(row).getByText("The security ticket mentions a 2FA bypass.")).toBeTruthy();
    expect(row.textContent).not.toContain("|");
  });

  it("shows a failed run's error and prompt but no empty Reply, and says what Run again does (O12, O14)", async () => {
    renderRuns(`?run=${failedKnown.id}`);

    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    expect(sheet.getByText(failure.message)).toBeTruthy();
    expect(sheet.getByText("Prompt")).toBeTruthy();
    expect(sheet.getByText("Run the same cleanup on leads.csv.")).toBeTruthy();
    expect(sheet.queryByText("Reply")).toBeNull();
    expect(sheet.queryByText("No reply.")).toBeNull();

    const button = sheet.getByRole<HTMLButtonElement>("button", { name: "Run again" });
    expect(button.disabled).toBe(false);
    const about = document.getElementById(button.getAttribute("aria-describedby")!);
    expect(about?.textContent).toBe(
      "Sends the prompt above, with its file, to data-janitor again, as a new message in its conversation. Chat opens to show the reply.",
    );
  });

  it("sends the prompt again, queued and without waiting, then opens Chat (O12)", async () => {
    const writes = renderRuns(`?run=${failedKnown.id}`);

    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    fireEvent.click(sheet.getByRole("button", { name: "Run again" }));

    await waitFor(() => expect(location.pathname).toBe(agentUrl));
    expect(location.search).toBe("");
    expect(writes).toEqual([{
      method: "POST",
      path: `${agentApi}/runs`,
      body: { prompt: "Run the same cleanup on leads.csv.", whileRunning: "queue", wait: false, files: [attachment] },
    }]);
  });

  it("says a running agent takes the prompt after its current run", async () => {
    renderRuns(`?run=${failedKnown.id}`, { status: "running" });

    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    const button = sheet.getByRole("button", { name: "Run again" });
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toContain(
      "as a new message in its conversation; it starts when the current run ends.",
    );
  });

  it("shows the pending question below the prompt on a waiting run", async () => {
    const lastRun = pendingRun("run_waiting", { question: "Which branch?" }, { startedAt: startedAt + 7000 });
    renderRuns("", { lastRun });

    const row = await screen.findByRole("row", { name: "Open run: Review my changes" });
    expect(within(row).getByText("Which branch?")).toBeTruthy();
    expect(within(row).getByText("Waiting").getAttribute("data-slot")).toBe("status-text");
    expect(within(row).queryByText("No reply")).toBeNull();
  });

  it.each([
    ["approval", "an approval", { tool: "merge" }],
    ["question", "a reply", { question: "Which branch?" }],
  ] as const)("blocks Run again and explains why for a pending %s", async (kind, waitsOn, prompt) => {
    const waiting = pendingRun("run_waiting", prompt, { kind, startedAt: startedAt + 7000 });
    const writes = renderRuns(`?run=${failedKnown.id}`, { lastRun: waiting });

    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    const button = sheet.getByRole<HTMLButtonElement>("button", { name: "Run again" });
    expect(button.disabled).toBe(true);
    const about = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(about.textContent).toBe(
      `data-janitor is waiting for ${waitsOn} in Chat. A new message would cancel it, so it can't run again until then.`,
    );
    expect(within(about).getByRole("link", { name: "Chat" }).getAttribute("href")).toBe(agentUrl);
    fireEvent.click(button);
    expect(writes).toEqual([]);
  });

  it("shows only what a failed run has when its prompt isn't kept, and says why it can't run again (O12, O14)", async () => {
    renderRuns(`?run=${failedOld.id}`);

    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    expect(sheet.getByText(failure.message)).toBeTruthy();
    expect(sheet.queryByText("Prompt")).toBeNull();
    expect(sheet.queryByText("Reply")).toBeNull();
    expect(sheet.queryByText("Not in the agent's recent history.")).toBeNull();
    expect(sheet.queryByRole("button", { name: "Run again" })).toBeNull();
    expect(sheet.getByText(
      "This run's prompt is no longer among the conversation's recent messages, so it can't be sent again from here.",
    )).toBeTruthy();
    // The details stay.
    expect(sheet.getByText(failedOld.id)).toBeTruthy();
  });

  it("offers Run again only on a failed run", async () => {
    renderRuns(`?run=${tableFirst.id}`);

    const sheet = within(await screen.findByRole("dialog", { name: "Run" }));
    expect(sheet.getByText("Reply")).toBeTruthy();
    expect(sheet.queryByRole("button", { name: "Run again" })).toBeNull();
  });

  it("keeps the error class on a failed row, in a stack short enough for a two-line row (O17)", async () => {
    renderRuns("");

    const row = await screen.findByRole("row", { name: `Open run: ${failure.message}` });
    expect(within(row).getByText("Failed")).toBeTruthy();
    const label = within(row).getByText("Model error");
    // The 20px badge, a 2px gap and a 16px line: 38px, inside the 40px a 52px row leaves.
    expect(label.className).toContain("text-xs/4");
    expect(label.parentElement?.className).toContain("gap-0.5");
  });
});
