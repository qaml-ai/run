export const API = {
  runs: "/v2/runs",
  runsSummary: "/v2/runs/summary",
  issues: "/v2/issues",
  sql: "/v2/analytics/sql",
  admission: "/v2/admission-events",
  admissionSummary: "/v2/admission-events/summary",
  users: "/v2/users",
  goals: "/v2/goals",
  events: "/v2/events",
  definitions: "/v2/definitions",
  agents: "/v2/agents",
  experiments: "/v2/experiments",
  usage: "/v2/usage",
  billing: "/v2/billing",
  me: "/v2/me",
  models: "/v2/models",
} as const;

export const detail = (base: string, id: string) => base + "/" + encodeURIComponent(id);

export function withQuery(path: string, fields: Record<string, string | number | boolean | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return query.size ? path + "?" + query : path;
}
export const experimentResults = (id: string) => detail(API.experiments, id) + "/results";
export const agentRun = (id: string, run: string) => detail(detail(API.agents, id) + "/runs", run);
export const agentHistory = (id: string) => detail(API.agents, id) + "/history";

export const agentPath = (id: string, resource: "runs" | "inputs" | "events" | "schedules") =>
  detail(API.agents, id) + "/" + resource;
export const cancelPath = (id: string, runId: string) => agentRun(id, runId) + "/cancel";
export const replayPath = (id: string, run: string) => agentRun(id, run) + "/replay";
