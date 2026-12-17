import { ApiError, type AgentEventRecord } from "./types.ts";

export type EventSchema = "v2" | "v3";

export function eventSchema(value: unknown, fallback: EventSchema = "v2"): EventSchema {
  if (value === undefined) return fallback;
  if (value === "v2" || value === "v3") return value;
  throw new ApiError(400, "invalid_request", "Event schema must be v2 or v3");
}

// Translate only protocol fields. Metadata, tool arguments, results and other user JSON are opaque.
export function v3Event(type: string, data: Record<string, unknown>) {
  const voice = type.startsWith("voice.session.");
  const fields = Object.entries(data).map(([key, value]) => {
    if (voice && key === "session") return ["callId", value];
    if (voice && key === "agent") return ["sessionId", value];
    return [key.replace(/^agent(?=$|_|[A-Z])/, "session")
      .replace(/Agent(Id|Key)$/, "Session$1")
      .replace(/_agent_(id|key)$/, "_session_$1")
      .replace(/^definition(?=$|_|[A-Z])/, "agent"), value];
  });
  return {
    type: type.replace(/^voice\.session\./, "voice.call.")
      .replace(/^(workflow_)?agent([._])/, "$1session$2")
      .replace(/^(workflow_)?definition([._])/, "$1agent$2"),
    data: Object.fromEntries(fields),
  };
}

export function v3Record(record: AgentEventRecord): AgentEventRecord {
  return { ...record, ...v3Event(record.type, record.data) };
}
