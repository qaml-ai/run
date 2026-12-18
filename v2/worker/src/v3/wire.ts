import { handoffs, type Receipt } from "./handoff.ts";
import type { Env, RunRecord } from "../types.ts";
import { v3ErrorCode } from "./model.ts";

const names = new Map(Object.entries({
  agentId: "sessionId", agentKey: "sessionKey", agentToken: "sessionToken", agentDeleted: "sessionDeleted",
  parentAgentId: "parentSessionId", childAgentId: "childSessionId", childAgentKey: "childSessionKey",
  sourceAgentId: "sourceSessionId", agentMs: "activeMs", agentTimeUsd: "activeTimeUsd",
  agent: "session", definition: "agent", definitionSlug: "agent", definitionId: "agentId", definitionName: "agentName",
}));
const records = new Set(["workflows", "runs", "run", "lastRun", "children", "groups", "scope", "filters", "events", "usage", "totals", "counts", "conversion", "forkedFrom"]);
const people = {
  userId: "personId", userFirstSeenSince: "personFirstSeenSince", userFirstSeenUntil: "personFirstSeenUntil",
  distinctUsers: "distinctPeople", eligibleUsers: "eligiblePeople", convertedUsers: "convertedPeople",
  userConversionRate: "personConversionRate",
};
const sessionUrl = (url: string) => url.replace(/^\/v2\/agents\//, "/v3/sessions/");

function errorView(error: Record<string, unknown>) {
  const view = { ...error };
  for (const key of ["code", "rawCode"]) {
    const code = error[key];
    if (typeof code === "string") view[key] = v3ErrorCode(code);
  }
  if (typeof error.message === "string" && !error.message.includes("scope:")) {
    view.message = error.message.replace(/\b(Agent|agent|Definition|definition)(s?)\b(?!:)/g,
      (_, noun: string, plural: string) => {
        const word = v3ErrorCode(noun.toLowerCase());
        return (noun[0] === noun[0].toLowerCase() ? word : word[0].toUpperCase() + word.slice(1)) + plural;
      }).replaceAll("/v2/sessions/", "/v3/sessions/");
  }
  return view;
}

type Owner = { receipts?: Map<string, Receipt>; handoffTools?: string[]; id: string; agent: string | null; agentId: string | null; agentName: string | null };

// Traverse only runtime envelopes. Structured model outputs, history messages, schemas, tool
// arguments and answers are customer data, even when their keys happen to be "agentId" or "error".
export function project(value: object, owner?: Owner): Record<string, unknown> {
  const view: Record<string, unknown> = Object.fromEntries(Object.entries(value).map(([key, raw]) => {
    let item: unknown = raw;
    // Workflow replay scope is a string. Reserve scope for the v3 read envelope.
    if (key === "scope" && "workflowId" in value) return ["replayScope", raw];
    if (key === "error" && "workflowId" in value) return [key, raw];
    if (key === "hint" && "taskId" in value && typeof raw === "string") {
      item = raw.replace("/v2/agents/", "/v3/sessions/").replace("/v2/workflows/", "/v3/workflows/");
    }
    else if (key === "error" && raw && typeof raw === "object") item = errorView(raw);
    else if (key === "definitionSlug" && raw === "") item = null;
    else if (key === "errorCode" && typeof raw === "string") item = v3ErrorCode(raw);
    else if (key === "statusUrl" && typeof raw === "string") item = sessionUrl(raw);
    else if (key === "object" && raw === "agent_deletion") item = "session_deletion";
    else if (key === "groupBy" && raw === "agent") item = "session";
    else if (key === "groups" && "groupBy" in value && value.groupBy === "errorCode" && Array.isArray(raw)) {
      item = raw.map(group => ({ ...project(group), key: v3ErrorCode(group.key) }));
    }
    else if (key === "runs" && Array.isArray(raw)) {
      // Both list shapes expose both IDs. A foreign key (on an input, event or calls page) stays a runId.
      item = raw.map(run => {
        const row = project(run, owner);
        const id = row.runId ?? row.id;
        return { title: null, ...row, id, runId: id };
      });
    }
    else if (records.has(key) && raw && typeof raw === "object") {
      item = Array.isArray(raw) ? raw.map(row => project(row)) : project(raw, owner);
    }
    return [names.get(key) ?? key, item];
  }));
  // Keep the original v3 user fields alongside the console spelling.
  for (const [key, alias] of Object.entries(people)) {
    if (Object.hasOwn(view, key)) view[alias] = view[key];
  }
  // Session-local RunRecords don't carry the tenant's binding. Never spread the private index row.
  if (owner && view.sessionId === owner.id && view.id && view.status) {
    const receipt = owner.receipts?.get(String(view.id));
    view.handedOff = false;
    if (receipt && owner.handoffTools?.includes(receipt.tool) && Array.isArray(view.toolCalls)
      && view.toolCalls.some(call => call.ok === true && call.id === receipt.callId && call.name === receipt.tool)) {
      view.handedOff = true;
      view.handoff = receipt;
      view.status = "completed";
      view.error = null;
    }
    view.agent = owner.agent;
    view.agentId = owner.agentId;
    view.agentName = owner.agentName;
  }
  return view;
}

function runCalls(run: RunRecord, offset: number, owner?: Owner) {
  // The model receipt index is stable across pages. Tool ids come from the original run.
  const responses = run.responses ?? [];
  const first = offset === 0;
  return {
    sessionId: run.agentId, runId: run.id,
    ...(owner && { agent: owner.agent, agentId: owner.agentId, agentName: owner.agentName }),
    calls: [
      ...responses.map(({ kind, ...receipt }) => ({
        ...receipt, id: `${run.id}:m:${receipt.index + 1}`, kind: "model", responseKind: kind,
      })),
      ...(first ? run.toolCalls.map(call => ({ ...call, kind: "tool" })) : []),
    ],
    nextResponseOffset: run.nextResponseOffset,
  };
}

export async function projectLocal(env: Env | undefined, data: object, owner?: Owner) {
  if (!env || !owner?.handoffTools?.length) return project(data, owner);
  return project(data, { ...owner, receipts: await handoffs(env, owner.id, data as Record<string, unknown>) });
}

export async function projectResponse(response: Response, callOffset?: number, oauth = false, owner?: Owner,
  read?: (data: object) => Promise<object>,
  titles?: (ids: string[]) => Promise<{ id: string; title: string | null }[]>, env?: Env) {
  if (!response.body || !response.headers.get("content-type")?.includes("application/json")) return response;
  const data = await response.json<Record<string, unknown>>();
  if (titles && response.ok) {
    const rows = (Array.isArray(data.runs) ? data.runs : [data]) as { id: string; title?: string | null }[];
    const byId = new Map((await titles(rows.map(r => r.id))).map(r => [r.id, r.title]));
    for (const row of rows) row.title = byId.get(row.id) ?? null;
  }
  const headers = new Headers(response.headers);
  const error = data.error as { code?: string; retryAfterSeconds?: number } | undefined;
  if (error?.code === "session_creation_pending") {
    error.retryAfterSeconds = 1;
    headers.set("Retry-After", String(error.retryAfterSeconds));
  }
  const body = callOffset !== undefined && response.ok ? runCalls(data as unknown as RunRecord, callOffset, owner) : await projectLocal(env, data, owner);
  if (oauth && "sessionToken" in body) delete body.sessionToken;
  headers.delete("content-length");
  const location = headers.get("location");
  if (location) headers.set("location", sessionUrl(location));
  const view = read && response.ok ? await read(body) : body;
  return view instanceof Response ? view : Response.json(view, { status: response.status, headers });
}
