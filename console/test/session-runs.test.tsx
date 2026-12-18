import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDetail, RunRecord, StoredMessage } from "@/lib/api";
import { AgentRuns } from "@/pages/agent/runs";
import { errorLabel } from "@/pages/agent/errors";
import { firstLine, transcriptsByRun } from "@/pages/agent/run-history";
import { json, pendingRun } from "./agent-fixtures";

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

function renderRuns(overrides: Partial<AgentDetail> = {}) {
  const runs = [tableFirst, failedKnown];
  const historyMessages = [...messages];
  if (overrides.lastRun) {
    runs.push(overrides.lastRun);
    historyMessages.push({
      seq: 4, runId: overrides.lastRun.id, role: "user", content: { text: "Review my changes" }, tokensEst: 3, createdAt: overrides.lastRun.startedAt,
    });
  }
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs });
    if (path === `${agentApi}/history?before=latest&limit=200`) return json({ messages: historyMessages });
    throw new Error(path);
  }));
  render(<AgentRuns agent={{ ...agent, ...overrides }} onOpenRun={vi.fn()} />);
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
    renderRuns({ lastRun: { ...base, status: "queued", endedAt: undefined, queuedAt: startedAt, ...position } });
    const row = await screen.findByRole("row", { name: "Open run: Review my changes" });
    expect(within(row).getByText(label)).toBeTruthy();
  });

  it("distinguishes queue expiry from a full queue", () => {
    expect(errorLabel("admission_queue_timeout")).toBe("Queue wait timed out");
    expect(errorLabel("admission_queue_full")).toBe("Queue full");
  });
});

describe("firstLine", () => {
  it("skips a leading table and reads the prose after it", () => {
    expect(firstLine(tableFirst.text)).toBe("The security ticket mentions a 2FA bypass.");
  });

  it("reads a reply that is only a table without pipes", () => {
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

describe("Session runs", () => {
  it("keeps the prompt with an attachment and joins queued messages for the same run", () => {
    const queued = { ...messages[2], seq: 4, content: { text: "Save the result." } };
    const transcript = transcriptsByRun([...messages, queued]).get(failedKnown.id);
    expect(transcript?.prompt).toBe("Run the same cleanup on leads.csv.\n\nSave the result.");
  });

  it("shows a reply that starts with a table without its pipes", async () => {
    renderRuns();

    const row = await screen.findByRole("row", { name: "Open run: What's the queue look like?" });
    expect(within(row).getByText("The security ticket mentions a 2FA bypass.")).toBeTruthy();
    expect(row.textContent).not.toContain("|");
  });

  it("shows the pending question below the prompt on a waiting run", async () => {
    const lastRun = pendingRun("run_waiting", { question: "Which branch?" }, { startedAt: startedAt + 7000 });
    renderRuns({ lastRun });

    const row = await screen.findByRole("row", { name: "Open run: Review my changes" });
    expect(within(row).getByText("Which branch?")).toBeTruthy();
    expect(within(row).getByText("Waiting").getAttribute("data-slot")).toBe("status-text");
    expect(within(row).queryByText("No reply")).toBeNull();
  });

  it("keeps the error class on a failed row, in a stack short enough for a two-line row", async () => {
    renderRuns();

    const row = await screen.findByRole("row", { name: "Open run: Run the same cleanup on leads.csv." });
    expect(within(row).getByText("Failed")).toBeTruthy();
    const label = within(row).getByText("Model error");
    // The 20px badge, a 2px gap and a 16px line: 38px, inside the 40px a 52px row leaves.
    expect(label.className).toContain("text-xs/4");
    expect(label.parentElement?.className).toContain("gap-0.5");
  });
});
