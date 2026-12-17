// Pi's tool summaries contain one result per call ID within a run. Never infer
// acknowledgment from a start event, tool arguments, text or a grade.
export function finalTool(status: unknown, endedAt: unknown, calls: unknown) {
  if ((status !== "completed" && status !== "failed") || typeof endedAt !== "number" || !Array.isArray(calls)) return;
  const last = calls.at(-1);
  if (last?.ok === true && typeof last.name === "string" && typeof last.id === "string" && last.id) {
    return { tool: last.name, callId: last.id, at: endedAt };
  }
}
