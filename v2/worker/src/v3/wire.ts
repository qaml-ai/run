import type { RunRecord } from "../types.ts";
import { v3ErrorCode } from "./model.ts";

const names = new Map(Object.entries({
  agentId: "sessionId", agentKey: "sessionKey", agentToken: "sessionToken", agentDeleted: "sessionDeleted",
  parentAgentId: "parentSessionId", childAgentId: "childSessionId", childAgentKey: "childSessionKey",
  sourceAgentId: "sourceSessionId", agentMs: "sessionMs", agentTimeUsd: "sessionTimeUsd", definitionSlug: "agentSlug",
  agent: "session", definition: "agentSlug",
}));
const records = new Set(["runs", "run", "lastRun", "children", "groups", "scope", "filters", "events", "usage", "totals", "forkedFrom"]);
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

// Traverse only runtime envelopes. Structured model outputs, history messages, schemas, tool
// arguments and answers are customer data, even when their keys happen to be "agentId" or "error".
export function project(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, raw]) => {
    let item: unknown = raw;
    if (key === "error" && raw && typeof raw === "object") item = errorView(raw);
    else if (key === "errorCode" && typeof raw === "string") item = v3ErrorCode(raw);
    else if (key === "statusUrl" && typeof raw === "string") item = sessionUrl(raw);
    else if (key === "object" && raw === "agent_deletion") item = "session_deletion";
    else if (key === "groupBy" && raw === "agent") item = "session";
    else if (key === "groups" && "groupBy" in value && value.groupBy === "errorCode" && Array.isArray(raw)) {
      item = raw.map(group => ({ ...project(group), key: v3ErrorCode(group.key) }));
    }
    else if (records.has(key) && raw && typeof raw === "object") item = Array.isArray(raw) ? raw.map(project) : project(raw);
    return [names.get(key) ?? key, item];
  }));
}

function runCalls(run: RunRecord, offset: number) {
  // The model receipt index is stable across pages. Tool ids come from the original run.
  const responses = run.responses ?? [];
  const first = offset === 0;
  return {
    sessionId: run.agentId, runId: run.id,
    calls: [
      ...responses.map(({ kind, ...receipt }) => ({
        ...receipt, id: `${run.id}:m:${receipt.index + 1}`, kind: "model", responseKind: kind,
      })),
      ...(first ? run.toolCalls.map(call => ({ ...call, kind: "tool" })) : []),
    ],
    nextResponseOffset: run.nextResponseOffset,
  };
}

export async function projectResponse(response: Response, callOffset?: number, oauth = false) {
  const data = await response.json<Record<string, unknown>>();
  const body = callOffset !== undefined && response.ok ? runCalls(data as unknown as RunRecord, callOffset) : project(data);
  if (oauth && "sessionToken" in body) delete body.sessionToken;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const location = headers.get("location");
  if (location) headers.set("location", sessionUrl(location));
  return Response.json(body, { status: response.status, headers });
}
