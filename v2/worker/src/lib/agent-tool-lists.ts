import { normalizeApprovalSummary } from "./approval.ts";
import { CREDENTIAL_KEY_RE } from "./egress-secrets.ts";
import { ApiError, type AgentUpsertInput } from "../types.ts";

type ToolLists = Pick<AgentUpsertInput, "tools" | "mcpServers">;
const fields = ["tools", "mcpServers"] as const;

export function assertToolLists(input: ToolLists): void {
  for (const field of fields) {
    if (input[field] !== undefined && !Array.isArray(input[field])) {
      throw new ApiError(400, "invalid_request", `\`${field}\` must be an array`);
    }
  }
  for (const tool of input.tools ?? []) {
    const summary = tool?.approvalSummary;
    if (summary === undefined) continue;
    const line = normalizeApprovalSummary(summary);
    if (line === undefined || /[\r\n\u2028\u2029]/.test(summary)) {
      throw new ApiError(400, "invalid_request", "approvalSummary must be a single line of at most 500 characters without control or bidi formatting characters");
    }
    if (line) tool.approvalSummary = line;
    else delete tool.approvalSummary;
  }
  for (const server of input.mcpServers ?? []) {
    const headers = server?.headers;
    if (headers != null && (typeof headers !== "object" || Array.isArray(headers) || Object.values(headers).some(v => typeof v !== "string"))) {
      throw new ApiError(400, "invalid_request", "MCP headers must be an object of strings");
    }
    const auth = server?.auth;
    if (auth?.type === "credential") {
      if (typeof auth.credential !== "string" || !CREDENTIAL_KEY_RE.test(auth.credential)
        || Object.keys(auth).some(k => k !== "type" && k !== "credential")
        || server.vaultOAuth || server.vaultWag || Object.keys(headers ?? {}).some(k => /^(authorization|host)$/i.test(k))) {
        throw new ApiError(400, "invalid_tool_auth", "Use one attached credential key without other authorization or Host headers");
      }
      continue;
    }
    const format = auth?.tokenFormat;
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
