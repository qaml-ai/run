import { defineExtension, defineTool, type JsonObject, type ToolRegistration } from "@earendil-works/pi-durable";
import { unknown } from "@earendil-works/pi-schema";
import { toJSONSchema } from "zod";
import { registerAdmissionTools } from "../hosted-mcp-admission.ts";
import { registerRunQueries } from "../hosted-mcp-observability.ts";
import { builtinAllowed } from "../lib/agent-policy.ts";
import type { RegisterFn } from "../lib/hosted-tool.ts";
import type { AgentConfig, Env } from "../types.ts";
import { formatToolOutput } from "./extensions.ts";

export function telemetryExtension(env: Env, config: () => Pick<AgentConfig, "tenantId" | "builtins" | "builtinTools">) {
  const { tenantId } = config();
  const tools: ToolRegistration[] = [];
  const register: RegisterFn = (name, _title, description, schema, annotations, handler) => {
    if (!annotations.readOnlyHint) return;
    tools.push(defineTool({
      name,
      description: description + " Times accept ISO, epoch ms or lookbacks like -24h.",
      parameters: toJSONSchema(schema, { io: "input" }) as JsonObject,
      callers: ["model", "tools"],
      structuredOutputSchema: unknown(),
      async execute(args) {
        const current = config();
        if (current.tenantId !== tenantId || !current.builtins.includes("telemetry") || !builtinAllowed(current, name)) {
          throw new Error("Telemetry tool disabled");
        }
        return formatToolOutput(await handler(schema.parse(args)), { structuredOutput: true });
      },
    }) as ToolRegistration);
  };
  // Match OAuth visibility. Never include example error text.
  registerRunQueries(env, tenantId, register, undefined, true);
  registerAdmissionTools(env, tenantId, register);
  return defineExtension({ name: "camelrun-telemetry", tools });
}
