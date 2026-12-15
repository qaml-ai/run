/** Relative to /console/. Turn numbers match the one-based replay points. */
export function runPath(agentId: string, runId: string, turn?: number, replay?: string | null) {
  return `agents/${encodeURIComponent(agentId)}/runs?run=${encodeURIComponent(runId)}`
    + (turn ? `&turn=${turn}` : "") + (replay ? `&replay=${encodeURIComponent(replay)}` : "");
}

/** Keep the failure location until the reviewer selects a different replay point.
 * Older drafts stored just the run URL. */
export function evidenceUrl(run: { url: string; turn: number }, turn = run.turn) {
  if (turn === run.turn && run.url.includes("&")) return run.url;
  return run.url.split("&", 1)[0] + `&turn=${turn}`;
}
