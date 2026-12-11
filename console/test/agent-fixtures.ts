import { vi } from "vitest";
import type { AgentSummary, Channel, PendingInputView, RunRecord } from "@/lib/api";

export const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
export const now = Date.now();
export const HOUR = 3_600_000;

export function agent(key: string, extra: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id: `agt_${key}`, key, model: "openai/gpt-5-mini", repoId: null, branch: "refs/heads/main", definition: null,
    running: false, createdAt: now - 48 * HOUR, updatedAt: now - HOUR,
    latestRun: { id: `run_${key}`, status: "completed", at: now - HOUR }, needsInput: false, failedRuns24h: 0, ...extra,
  };
}

export const waiting = (key: string, at: number) => agent(key, { updatedAt: at, latestRun: { id: `run_${key}`, status: "input_required", at }, needsInput: true });
export const failed = (key: string, at: number) => agent(key, {
  updatedAt: at, latestRun: { id: `run_${key}`, status: "failed", at, error: { code: "model_error" } }, failedRuns24h: 1,
});

export const slack: Channel = {
  id: "ch_northwind.0a1b2c3d4e5f", kind: "slack", adapter: "slack", name: "support-slack", definition: "support-agent",
  outboundUrl: null, createdAt: now, webhookUrl: "https://run.example/hook",
};

/** A full account: the unpaged list holds the 200 most recent; the paged one walks every agent, newest first. */
export function stubAccount(every: AgentSummary[], { failures = { runs: 0, agents: 0 }, extra }: {
  failures?: { runs: number; agents: number };
  extra?: (path: string) => Response | Promise<Response> | undefined;
} = {}) {
  const sorted = [...every].sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    calls.push(path);
    const handled = extra?.(path);
    if (handled) return handled;
    const url = new URL(path, "http://console.test");
    if (url.pathname === "/console/v2/agents") {
      if (!url.searchParams.has("limit")) return json({ agents: sorted.slice(0, 200), failures24h: failures });
      const prefix = url.searchParams.get("prefix") ?? "";
      const matching = sorted.filter(row => row.key.startsWith(prefix) || row.id.startsWith(prefix));
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const limit = Number(url.searchParams.get("limit"));
      const page = matching.slice(from, from + limit).map(({ failedRuns24h: _, ...rest }) => rest);
      return json({ agents: page, total: matching.length, ...(from + limit < matching.length ? { nextCursor: String(from + limit) } : {}) });
    }
    if (url.pathname.endsWith("/history")) return json({ messages: [] });
    if (url.pathname === "/console/v2/channels") return json({ channels: [slack] });
    if (url.pathname === "/console/v2/definitions") return json({ definitions: [] });
    if (url.pathname === "/console/v2/usage") return json({ days: [] });
    return json({});
  }));
  return calls;
}

export function pendingRun(id: string, prompt: PendingInputView["prompt"], {
  actor, kind = "question", startedAt = now - HOUR, agentId = "agt_1",
}: { actor?: string; kind?: PendingInputView["kind"]; startedAt?: number; agentId?: string } = {}): RunRecord {
  return {
    id, agentId, actor, idempotencyKey: null, startedAt, status: "input_required",
    text: "", output: null, batchedInto: null, toolCalls: [], filesChanged: [], error: null,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 },
    inputs: [{
      id: `inp_${id}`, runId: id, toolCallId: `tc_${id}`, kind, prompt, status: "pending", expiresAt: startedAt + 14 * 24 * HOUR,
    }],
  };
}
