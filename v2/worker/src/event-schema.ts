import { ApiError, type AgentEventRecord } from "./types.ts";

export type EventSchema = "v2" | "v3";

export function eventSchema(value: unknown, fallback: EventSchema = "v2"): EventSchema {
  if (value === undefined) return fallback;
  if (value === "v2" || value === "v3") return value;
  throw new ApiError(400, "invalid_request", "Event schema must be v2 or v3");
}

// Translate only protocol fields. Metadata, tool arguments, results and other user JSON are opaque.
export function v3Event(type: string, data: Record<string, unknown>, voiceSessionId?: string) {
  if (type.startsWith("voice.") || (type === "usage.recorded" && typeof data.session === "string" && data.session.startsWith("vc_"))) {
    const { session, agent, agentId, ...rest } = data;
    // Pre-upgrade queue entries may only carry the caller's key.
    const sessionId = voiceSessionId ?? agentId ?? (typeof agent === "string" && agent.startsWith("agt_") ? agent : undefined);
    return {
      type: type.replace(/^voice\.session\./, "voice.call.").replace(/^voice\.agent\./, "voice.session."),
      data: { ...rest, callId: session, ...(sessionId ? { sessionId } : { sessionKey: agent }) },
    };
  }
  const fields = Object.entries(data).map(([key, value]) => {
    return [key.replace(/^agent(?=$|_|[A-Z])/, "session")
      .replace(/Agent(Id|Key)$/, "Session$1")
      .replace(/_agent_(id|key)$/, "_session_$1")
      .replace(/^definition(?=$|_|[A-Z])/, "agent"), value];
  });
  return {
    type: type.replace(/^(workflow_)?agent([._])/, "$1session$2")
      .replace(/^(workflow_)?definition([._])/, "$1agent$2"),
    data: Object.fromEntries(fields),
  };
}

export function v3Record(record: AgentEventRecord): AgentEventRecord {
  return { ...record, ...v3Event(record.type, record.data) };
}
