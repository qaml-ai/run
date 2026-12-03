import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  MCP_CLIENT_KINDS,
  MCP_CLIENT_LABELS,
  type McpClientKind,
} from "../../../shared/ops-types.ts";

export { MCP_CLIENT_KINDS, MCP_CLIENT_LABELS, type McpClientKind };

const decodeRedirectUri = Schema.decodeUnknownOption(Schema.URLFromString);

/** Classification uses OAuth registration metadata, never a user agent or a model name. */
export function mcpClientKind(clientName: string, redirectUris: readonly string[]): McpClientKind {
  for (const uri of redirectUris) {
    const decoded = decodeRedirectUri(uri);
    if (Option.isNone(decoded)) {
      /* Malformed metadata supplies no host evidence. */
      continue;
    }
    const { protocol, hostname } = decoded.value;
    if (protocol !== "https:") continue;
    if (hostname === "chatgpt.com" || hostname === "chat.openai.com") return "chatgpt";
    if (hostname === "claude.ai") return "claude";
  }
  switch (clientName.trim().toLowerCase()) {
    case "chatgpt":
      return "chatgpt";
    case "codex":
      return "codex";
    case "claude":
    case "claude code":
      return "claude";
    default:
      return "other";
  }
}
