import { findToolNamed, toCodemodeIdentifier } from "@earendil-works/pi-codemode/names";
import { DELEGATE_TOOL_NAMES } from "../lib/delegate-roster.ts";
import { HISTORY_TOOL_NAMES } from "./history-core.ts";

// The mock model and the vendor conformance server see only the rendered prompt. They have no
// Harness agent to query. For a namespace with no inline declarations, recognize camelRun's
// [CALL:...] directives without treating an arbitrary disabled tool as available.
const groups: Record<string, readonly string[]> = {
  repo: ["list_files", "grep_files", "delete_file", "repo_checkpoint", "repo_restore", "repo_history", "repo_diff", "view_image", "render_image"],
  delegate: DELEGATE_TOOL_NAMES,
  swarm: ["map_agents", "run_agents", "get_swarm_result"],
  skills: ["read_skill", "search_skills"],
  history: HISTORY_TOOL_NAMES,
  memory: ["memory_list", "memory_read", "memory_write", "memory_delete"],
  channel: ["send_channel_message"],
};

export function mockCodemodeLookup(system: string): (name: string) => string | undefined {
  const tools: { name: string; id: string }[] = [];
  const summarized = new Set<string>();
  for (const section of system.matchAll(/<codemode>([\s\S]*?)<\/codemode>/g)) {
    let namespace = "";
    for (const line of section[1]!.split("\n")) {
      const group = /^- ([\w.-]+)(?:: |$)/.exec(line);
      if (group) {
        namespace = group[1]!;
        summarized.add(namespace);
      }
      const heading = /^### `([^`]+)`(?: \(`([^`]+)`\))?$/.exec(line);
      if (heading) {
        tools.push({ name: heading[2] ?? heading[1]!, id: heading[1]! });
        summarized.delete(namespace);
      }
      if (line.startsWith("Tools scripts can call: ")) {
        for (const id of line.slice("Tools scripts can call: ".length).split(", ")) tools.push({ name: id, id });
      }
    }
  }
  return name => {
    const declared = tools.find(tool => tool.id === name) ?? findToolNamed(tools, name);
    if (declared) return declared.id;
    const group = name.includes("__") || name.includes(":") ? "mcp" : name.startsWith("browser_") ? "browser"
      : Object.keys(groups).find(key => groups[key]!.includes(name));
    return group && summarized.has(group) ? toCodemodeIdentifier(name) : undefined;
  };
}
