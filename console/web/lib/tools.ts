import type { BuiltinSuite } from "@/lib/api";

export interface ToolInfo {
  id: BuiltinSuite;
  /** One plain line: what the agent can do with it. No infrastructure names. */
  description: string;
  /** Shown first; the rest sit under "More tools". */
  common: boolean;
}

/** The built-in tools, in the order the console lists them. */
export const TOOLS: ToolInfo[] = [
  { id: "files", description: "Read, write and search files in the agent's workspace.", common: true },
  { id: "bash", description: "Run shell commands in a private sandbox.", common: true },
  { id: "web_fetch", description: "Open a web page and read it.", common: true },
  { id: "web_search", description: "Search the web.", common: true },
  { id: "codemode", description: "Write short scripts that call several tools in one step.", common: false },
  { id: "images", description: "Create images, and look at the ones it's given.", common: false },
  { id: "delegate", description: "Hand work to other agents and wait for their answers.", common: false },
  { id: "workflows", description: "Split a big job across many agents and keep it going after the run ends.", common: false },
  { id: "human", description: "Ask a person a question, or for approval before acting.", common: false },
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
