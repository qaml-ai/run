import { vi } from "vitest";

// Keep the real SQL helpers and analytics error classification. By default a session has
// no recorded activity or issues. Individual tests supply the reads they exercise.
const original = await vi.importActual<typeof import("@/lib/client/api")>("@/lib/client/api");
export const columns = original.columns;
const { literal, timeFilter, isAnalyticsUnavailable } = original.api;
export const api = {
  literal, timeFilter, isAnalyticsUnavailable,
  getSession: vi.fn(), listPendingInputs: vi.fn(), getSessionHistory: vi.fn(), listSessionSchedules: vi.fn(),
  listSessionEvents: vi.fn(), followSession: vi.fn(), answerInput: vi.fn(), cancelRun: vi.fn(),
  listSessionRuns: vi.fn(), sendMessage: vi.fn(), setSessionModel: vi.fn(), listRuns: vi.fn(), summarizeRuns: vi.fn(), getLimits: vi.fn(),
  listAdmissionEvents: vi.fn(async () => ({ events: [] })),
  sql: vi.fn(async () => ({ rows: [], coverage: { dataStartAt: null, truncated: false }, truncated: false, cut: false })),
  listIssues: vi.fn(async () => ({ issues: [] })),
  listIssueGroups: vi.fn(async () => ({ groups: [], truncated: false, freshnessLagMs: null })),
  findRuns: vi.fn(async () => ({ runs: [] })),
};
