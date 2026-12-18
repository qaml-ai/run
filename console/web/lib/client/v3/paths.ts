export const API = {
  runs: "/v3/runs",
  runsSummary: "/v3/runs/summary",
  issues: "/v3/issues",
  sql: "/v3/analytics/sql",
  admission: "/v3/admission-events",
  admissionSummary: "/v3/admission-events/summary",
  people: "/v3/people",
  goals: "/v3/goals",
  events: "/v3/events",
  sessions: "/v3/sessions",
  agents: "/v3/agents",
  experiments: "/v3/experiments",
  usage: "/v3/usage",
  billing: "/v3/billing",
  limits: "/v3/limits",
  slotHistory: "/v3/slots/history",
  me: "/v3/me",
  models: "/v3/models",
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
export const sessionPath = (id: string, resource: "history" | "runs" | "inputs" | "messages" | "events" | "schedules") =>
  detail(API.sessions, id) + "/" + resource;
export const runPath = (id: string, run: string) => detail(sessionPath(id, "runs"), run);
export const cancelPath = (id: string, run: string) => runPath(id, run) + "/cancel";
export const replayPath = (id: string, run: string) => runPath(id, run) + "/replay";
