export type UsageTotals = { responses: number; input: number; output: number; cost: number };
export type UsageModel = UsageTotals & { model: string; kind: string };
export type UsageRow = UsageModel & { day: string };
export type UsageResponse = { days: UsageRow[] };
export type SessionUsage = UsageTotals & {
  sessionId: string; sessionKey: string | null; sessionDeleted?: boolean; models: UsageModel[];
};
export type UsageBySession = {
  sessions: SessionUsage[];
  otherSessions: (UsageTotals & { count: number }) | null;
  unattributed: UsageTotals;
};

type WindowDays = { days: readonly string[]; since: number; until: number };

/** The UTC days a Home window touches. Usage is kept by UTC day, so a local window can start or end a day off. */
export function utcSpan({ since, until }: Pick<WindowDays, "since" | "until">) {
  return { first: new Date(since).toISOString().slice(0, 10), last: new Date(Math.max(since, until - 1)).toISOString().slice(0, 10) };
}

// Ask for one day more than the local length so a window that straddles UTC midnight is never cut short.
export function usageDays(window: Pick<WindowDays, "days">) {
  return Math.min(365, window.days.length + 1);
}

export function inWindow(row: Pick<UsageRow, "day">, window: Pick<WindowDays, "since" | "until">) {
  const { first, last } = utcSpan(window);
  return row.day >= first && row.day <= last;
}

type LineIdentity = { key: string; label: string; kind: "model" | "sandbox" | "image" | "other" };
type UsageLine = LineIdentity & UsageTotals;

function identifyLine({ kind, model }: UsageRow): LineIdentity {
  switch (kind ?? "") {
    case "":
    case "turn":
      return { key: `model:${model}`, label: model, kind: "model" };
    case "vm":
      return { key: "sandbox", label: "Running time", kind: "sandbox" };
    case "image":
      return { key: "image", label: "Image rendering", kind: "image" };
    default:
      return { key: `${kind}:${model}`, label: `${model} (${kind})`, kind: "other" };
  }
}

function addLine(lines: Map<string, UsageLine>, identity: LineIdentity, row: UsageRow) {
  const line = lines.get(identity.key) ?? { ...identity, responses: 0, input: 0, output: 0, cost: 0 };
  line.responses += row.responses;
  line.input += row.input;
  line.output += row.output;
  line.cost += row.cost;
  lines.set(line.key, line);
}

/**
 * Biggest spend first. Running time (agents at work, billed by the hour) is not a model, so it always comes last,
 * where model lists set it apart.
 */
function sortedLines(lines: Map<string, UsageLine>): UsageLine[] {
  return [...lines.values()]
    .filter(line => line.cost !== 0 || line.responses !== 0 || line.input !== 0 || line.output !== 0)
    .sort((a, b) =>
      Number(a.kind === "sandbox") - Number(b.kind === "sandbox")
      || b.cost - a.cost || b.responses - a.responses || a.label.localeCompare(b.label));
}

function modelLines(rows: readonly UsageRow[]) {
  const lines = new Map<string, UsageLine>();
  for (const row of rows) addLine(lines, identifyLine(row), row);
  return sortedLines(lines);
}

function csvCell(value: string | number): string {
  // Names are free-form: one that starts like a formula is kept as text, so a spreadsheet never runs it.
  const cell = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  return /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, "\"\"")}"` : cell;
}

/** Exports grouped spend lines or raw daily rows as CSV. */
export function usageCsv(usage: readonly UsageRow[], by: "model" | "day"): string {
  const rows = by === "model"
    ? [
      ["model", "responses", "input", "output", "cost_usd"],
      ...modelLines(usage).map(line => [line.label, line.responses, line.input, line.output, line.cost.toFixed(6)]),
    ]
    : [
      ["day_utc", "model", "kind", "responses", "input", "output", "cost_usd"],
      ...usage.toSorted((a, b) => b.day.localeCompare(a.day) || b.cost - a.cost).map(row => [
        row.day, row.model, row.kind ?? "", row.responses, row.input, row.output, row.cost.toFixed(6),
      ]),
    ];
  return rows.map(row => row.map(csvCell).join(",")).join("\n") + "\n";
}

/** By session as CSV: one line per session (a model line each), the sessions past the list summed, then spend with no session. */
export function sessionUsageCsv(data: UsageBySession): string {
  const rows: Array<Array<string | number>> = [["session", "session_id", "model", "responses", "input", "output", "cost_usd"]];
  for (const session of data.sessions) {
    for (const model of session.models) {
      rows.push([session.sessionKey ?? "(deleted)", session.sessionId, model.model, model.responses, model.input, model.output, model.cost.toFixed(6)]);
    }
  }
  if (data.otherSessions) {
    const other = data.otherSessions;
    rows.push([`(${other.count} more sessions)`, "", "", other.responses, other.input, other.output, other.cost.toFixed(6)]);
  }
  const none = data.unattributed;
  rows.push(["(not tied to a session)", "", "", none.responses, none.input, none.output, none.cost.toFixed(6)]);
  return rows.map(row => row.map(csvCell).join(",")).join("\n") + "\n";
}
