import { ApiError, type AgentUpsertInput } from "../types.ts";

type ToolLists = Pick<AgentUpsertInput, "tools" | "mcpServers">;
const fields = ["tools", "mcpServers"] as const;

export function assertToolLists(input: ToolLists): void {
  for (const field of fields) {
    if (input[field] !== undefined && !Array.isArray(input[field])) {
      throw new ApiError(400, "invalid_request", `\`${field}\` must be an array`);
    }
  }
  for (const server of input.mcpServers ?? []) {
    const format = server?.auth?.tokenFormat;
    if (format !== undefined && format !== "legacy" && format !== "rfc9068") {
      throw new ApiError(400, "invalid_tool_auth", "Unsupported runtime token format");
    }
  }
}

// V2-L52: deletion opens Pi to abort runs even on an unused agent. Repair only the
// decoded row, including definitions that would pass malformed lists to new agents.
export function normalizeStoredToolLists(config: ToolLists): void {
  for (const field of fields) {
    if (config[field] !== undefined && !Array.isArray(config[field])) config[field] = [];
  }
}
