import { canonicalApiOrigin, type AgentSummary, type Me } from "@/lib/api";
import { listedAgents } from "@/lib/agents";
import { PLAYGROUND_KEY } from "@/lib/onboarding";
import { latestRunFailed } from "@/lib/status";

/**
 * The nudge to use camelRun from a coding agent (Claude Code, Codex, …) through camelRun's hosted MCP: a small card at
 * the foot of the sidebar's nav that shows what you could ask, and a dialog with the steps to connect.
 *
 * There is no connection check: the console can't tell which person on a team connected which tool, so the card ends
 * when its person closes it or finishes the steps, in this browser, per account.
 */

/** The setup the dialog offers. Claude Code and Codex have their own commands; any other tool adds the URL. */
export type McpTool = "claude-code" | "codex" | "other";

export const MCP_TOOLS: { id: McpTool; name: string }[] = [
  { id: "claude-code", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "other", name: "Another tool" },
];

export const mcpUrl = () => `${canonicalApiOrigin()}/mcp`;

/**
 * What each tool's first step copies, in the pieces it may wrap between, so a line never breaks inside a flag (at its
 * hyphens) or between a flag and a short value. `--scope user` adds camelRun for every folder: Claude Code's default
 * scope is the folder the command ran in, so camelRun would be missing when Claude Code starts anywhere else.
 */
export const claudeCodeParts = (url = mcpUrl()) => ["claude mcp add", "--scope user", "--transport http", "camelrun", url];
export const codexParts = (url = mcpUrl()) => ["codex mcp add camelrun", "--url", url];
export const CODEX_LOGIN = "codex mcp login camelrun";
export const claudeCodeCommand = (url = mcpUrl()) => claudeCodeParts(url).join(" ");
export const codexCommand = (url = mcpUrl()) => codexParts(url).join(" ");

/**
 * The names that roll on the card, each beside one thing to ask, and the tab each opens on. Every one is covered by the
 * dialog: Claude Code and Codex by their own steps, Antigravity by "Another tool", which names it (it adds a remote MCP
 * server by URL and signs in with OAuth).
 */
export const ASK_TOOLS: readonly { name: string; tool: McpTool }[] = [
  { name: "Claude Code", tool: "claude-code" },
  { name: "Codex", tool: "codex" },
  { name: "Antigravity", tool: "other" },
];

/**
 * A thing to ask, as the card shows it: two lines, broken where a person would pause, never mid-name. `name` is the
 * account's own agent inside it, which the card keeps whole on its line.
 */
export interface Ask {
  lines: readonly [string, string];
  name?: string;
}

/** The ask as one line, as it's copied and as the dialog shows it. */
export const askText = (ask: Ask) => ask.lines.join(" ");

/**
 * First pass by length. The card checks the actual widths in its font before showing these.
 * A failed agent's name past 16 moves "fail?" down to the second line.
 */
const NAME_FITS = { failed: 16, failedLong: 21, waiting: 21, schedule: 24 };

function failedAsk(name: string): Ask | undefined {
  if (name.length <= NAME_FITS.failed) return { lines: [`Why did ${name} fail?`, "Fix it if you can."], name };
  if (name.length <= NAME_FITS.failedLong) return { lines: [`Why did ${name}`, "fail? Fix it if you can."], name };
  return undefined;
}

export const GENERAL_ASKS: readonly Ask[] = [
  { lines: ["Make an agent that reviews", "my pull requests."] },
  { lines: ["Which of my agents cost", "the most this week?"] },
  { lines: ["Make an agent that answers", "support email."] },
];

/**
 * Three things the person could ask, one per rolling name, using their own agents' names where they fit: a failed
 * agent first (the most useful thing to hand over), then a schedule, then one waiting for a reply. An account with
 * none of those gets general asks.
 */
export function askPrompts(agents?: readonly AgentSummary[]): Ask[] {
  const own = listedAgents(agents ?? []).filter(agent => agent.key !== PLAYGROUND_KEY);
  const failed = own.find(agent => latestRunFailed(agent) && failedAsk(agent.key));
  const waiting = own.find(agent =>
    agent !== failed && agent.key.length <= NAME_FITS.waiting && (agent.needsInput || agent.latestRun?.status === "input_required"));
  const other = own.find(agent => agent !== failed && agent !== waiting && agent.key.length <= NAME_FITS.schedule);
  const asks: Ask[] = [];
  if (failed) asks.push(failedAsk(failed.key)!);
  if (other) asks.push({ lines: [`Run ${other.key}`, "every weekday at 9am."], name: other.key });
  if (waiting) asks.push({ lines: [`What is ${waiting.key}`, "waiting for?"], name: waiting.key });
  for (const general of GENERAL_ASKS) {
    if (asks.length < ASK_TOOLS.length) asks.push(general);
  }
  return asks;
}

// ---- Where it fits.

/**
 * The card keeps this much room above it (from the nav) and below it (from Docs) in the sidebar's slot between them.
 * It never pushes or scrolls the nav.
 */
export const NUDGE_ROOM = { above: 8, below: 12 };

export type NudgeForm = "full" | "compact" | "hidden";

/**
 * The form that fits a slot `slot` pixels tall: the whole card (`whole` tall), else its short form without the ask
 * (`short`), else none. In the console's sidebar the whole card fits from a 714px-tall window (a 1440x900 screen with
 * the Dock), the short one from 660px.
 */
export function nudgeForm(slot: number, { short, whole }: { short: number; whole: number }): NudgeForm {
  const room = slot - NUDGE_ROOM.above - NUDGE_ROOM.below;
  return room >= whole ? "full" : room >= short ? "compact" : "hidden";
}

// ---- What this browser remembers, per account.

/** Older servers, before teams, identified a person by tenant alone. */
export const nudgeAccount = (me: Pick<Me, "accountId" | "tenantId">) => me.accountId ?? me.tenantId;

const endedKey = (account: string) => `camelrun:mcp-nudge:${account}`;
const sessionsKey = (account: string) => `camelrun:mcp-nudge-sessions:${account}`;
const thisSessionKey = (account: string) => `camelrun:mcp-nudge-session:${account}`;
const toolKey = (account: string) => `camelrun:mcp-nudge-tool:${account}`;

/** After this many sessions in which the card was seen and never opened, it stops coming back. */
export const NUDGE_SESSIONS = 3;

// A full store can still return the old value. Keep failed writes ahead of it until a write succeeds.
const memory = new Map<string, string>();
const local = () => localStorage;
const session = () => sessionStorage;

function read(storage: () => Storage, name: string): string | null {
  const override = memory.get(name);
  if (override !== undefined) return override;
  try {
    return storage().getItem(name);
  } catch {
    return null;
  }
}

function write(storage: () => Storage, name: string, value: string) {
  try {
    storage().setItem(name, value);
    memory.delete(name);
  } catch {
    memory.set(name, value);
  }
}

const sessions = (account: string) => Number(read(local, sessionsKey(account))) || 0;

/** This session can still open the card, even on a return from Settings during the third visit. */
export function nudgeEnded(account: string) {
  if (read(local, endedKey(account))) return true;
  const pending = read(session, thisSessionKey(account)) === "seen" ? 1 : 0;
  return sessions(account) - pending >= NUDGE_SESSIONS;
}

export const endNudge = (account: string, how: "dismissed" | "finished") => write(local, endedKey(account), how);

/** The first time the card is on screen in a browser session, that session counts toward `NUDGE_SESSIONS`. */
export function countNudgeSeen(account: string) {
  if (read(session, thisSessionKey(account))) return;
  write(session, thisSessionKey(account), "seen");
  write(local, sessionsKey(account), String(sessions(account) + 1));
}

/** Opening the card takes its session back out of the count: it was seen and opened. */
export function countNudgeOpened(account: string) {
  const state = read(session, thisSessionKey(account));
  if (state === "opened") return;
  write(session, thisSessionKey(account), "opened");
  if (state === "seen") write(local, sessionsKey(account), String(Math.max(0, sessions(account) - 1)));
}

/** The tool picked last time in the dialog, if one was. */
export function savedTool(account: string): McpTool | undefined {
  const saved = read(local, toolKey(account));
  return MCP_TOOLS.find(tool => tool.id === saved)?.id;
}

export const rememberTool = (account: string, tool: McpTool) => write(local, toolKey(account), tool);
