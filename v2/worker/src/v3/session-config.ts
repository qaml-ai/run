import * as z from "zod";
import { sharedAgentConfigFields as config } from "../hosted-mcp-agent-config.ts";

// REST and MCP accept the same subset. Model and spend changes have separate idle-only routes.
export const sessionConfigPatch = z.strictObject({
  instructions: config.instructions,
  systemPrompt: config.instructions,
  tools: config.tools,
  mcpServers: config.mcpServers,
  builtins: config.builtins,
  builtinTools: config.builtinTools,
  skills: config.skills,
  approvalRequired: config.approvalRequired,
});
