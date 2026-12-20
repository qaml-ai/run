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

export function stubAccount(agents: AgentSummary[], { extra }: {
  extra: (path: string) => Response | undefined;
}) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const handled = extra(path);
    if (handled) return handled;
    const url = new URL(path, "http://console.test");
    if (url.pathname === "/console/v2/agents") return json({ agents, failures24h: { runs: 0, agents: 0 } });
    if (url.pathname.endsWith("/history")) return json({ messages: [] });
    if (url.pathname === "/console/v2/channels") return json({ channels: [slack] });
    if (url.pathname === "/console/v2/definitions") return json({ definitions: [] });
    if (url.pathname === "/console/v2/usage") return json({ days: [] });
    return json({});
  }));
}

export function pendingRun(id: string, prompt: PendingInputView["prompt"], {
  startedAt = now - HOUR,
}: { startedAt?: number } = {}): RunRecord {
  return {
    id, agentId: "agt_1", idempotencyKey: null, startedAt, status: "input_required",
    text: "", output: null, batchedInto: null, toolCalls: [], filesChanged: [], error: null,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 },
    inputs: [{
      id: `inp_${id}`, runId: id, toolCallId: `tc_${id}`, kind: "question", prompt, status: "pending", expiresAt: startedAt + 14 * 24 * HOUR,
    }],
  };
}
