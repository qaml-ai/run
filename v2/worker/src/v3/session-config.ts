import * as z from "zod";
import { mcpCustomToolRuntimeSchema, sharedAgentConfigFields as config } from "../hosted-mcp-agent-config.ts";
import { sandboxField } from "../hosted-mcp-coding.ts";

// REST and MCP accept the same subset. Model and spend changes have separate idle-only routes.
export const sessionConfigFields = {
  instructions: config.instructions,
  systemPrompt: config.instructions,
  tools: config.tools,
  mcpServers: config.mcpServers,
  builtins: config.builtins,
  builtinTools: config.builtinTools,
  skills: config.skills,
  approvalRequired: config.approvalRequired,
  sandbox: sandboxField,
};

// Keep tools/list compact. Validate nested tool fields on the REST path for both transports.
export const sessionConfigPatch = z.strictObject({
  ...sessionConfigFields,
  tools: z.array(mcpCustomToolRuntimeSchema.extend({ background: z.boolean().optional() })).optional(),
});
