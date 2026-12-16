import type { BuiltinSuite } from "@/lib/api";

export interface ToolInfo {
  id: BuiltinSuite;
  /** One plain line: what the agent can do with it. No infrastructure names. */
  description: string;
  /** Shown first; the rest sit under "More tools". */
  common: boolean;
}

/**
 * The built-in tools, in the order the console lists them. The id is the name the API takes; the line says what it
 * lets the agent do, checked against the suites in v2/worker/src/pi (workflow-guards.ts `enabledBySuite`).
 */
export const TOOLS: ToolInfo[] = [
  // read, write, edit, list_files, grep_files, delete_file, view_image, and the repository's versions.
  { id: "files", description: "Read, write and search its files, and look at the images among them.", common: true },
  { id: "bash", description: "Run commands and scripts on a private computer of its own.", common: true },
  { id: "web_fetch", description: "Open a web page and read it.", common: true },
  { id: "web_search", description: "Search the web.", common: true },
  // The codemode tool: JavaScript that calls the agent's other tools (`await tools.<name>(args)`).
  { id: "codemode", description: "Write a short program that uses its other tools, to do many steps in one go.", common: false },
  // render_image: SVG to a PNG saved in its files.
  { id: "images", description: "Draw pictures, like charts and diagrams, and save them as image files.", common: false },
  // delegate, spawn_agent, send_message, wait_agent: helper agents it starts and hears back from.
  { id: "delegate", description: "Hand parts of a task to helper agents and use their answers.", common: false },
  // run_workflow: a script of steps (commands, tool calls, waits, some at once), each result kept by its key.
  { id: "workflows", description: "Run a long job as a script of steps that can pick up where it stopped.", common: false },
  { id: "telemetry", description: "Read runs, errors and admission events across this account.", common: false },
  // ask_human: the run waits for the answer.
  { id: "human", description: "Stop and ask a person a question, or for approval, then go on with the answer.", common: false },
];

const listed = (value: string) => TOOLS.some(tool => tool.id === value);

/** Built-ins the console doesn't list ("skills", say), in their order. Every edit keeps them as they are. */
export const unlistedTools = <T extends string>(values: readonly T[]) => values.filter(value => !listed(value));

/**
 * `value` with one tool turned on or off. The tools the console lists keep its order; the ones it doesn't list
 * ("skills", say) are always kept, in their order, after them.
 */
export function toggleTool(value: readonly BuiltinSuite[], id: BuiltinSuite, on: boolean): BuiltinSuite[] {
  if (!on) return value.filter(tool => tool !== id);
  if (value.includes(id)) return [...value];
  return [...TOOLS.map(tool => tool.id).filter(tool => tool === id || value.includes(tool)), ...unlistedTools(value)];
}

/** What a new agent gets when nobody picks: the same default the New agent form had. */
export const DEFAULT_TOOLS: BuiltinSuite[] = ["files", "web_fetch"];
