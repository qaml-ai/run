/**
 * The glue `pi/extensions.ts` uses to register the session tools in the `browser` namespace (kept here so that file
 * only calls in): the session tools themselves, and the session form of `browser_snapshot`, `browser_screenshot` and
 * `browser_extract`.
 */
import { defineTool, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import type { LlmToolSchema } from "../types.ts";
import type { BrowserSessionManager } from "./manager.ts";
import {
  DUAL_MODE_DESCRIPTIONS,
  DUAL_MODE_SESSION_PROPERTIES,
  DUAL_MODE_TOOL_NAMES,
  executeSessionTool,
  isSessionCall,
  SESSION_TOOL_SCHEMAS,
  type SessionToolName,
  type SessionToolResult,
} from "./tools.ts";

export interface BrowserSessionToolOptions {
  getManager: () => BrowserSessionManager;
  getRunId: () => string | null;
}

/** A stateless browser tool's schema with its session form merged in (for the three dual-mode tools). */
export function withSessionForm(schema: LlmToolSchema): LlmToolSchema {
  const name = schema.name as (typeof DUAL_MODE_TOOL_NAMES)[number];
  if (!(DUAL_MODE_TOOL_NAMES as readonly string[]).includes(name)) return schema;
  const params = schema.parameters as { properties?: Record<string, unknown>; required?: string[] };
  return {
    ...schema,
    description: schema.description + DUAL_MODE_DESCRIPTIONS[name],
    parameters: {
      ...params,
      properties: { ...(params.properties ?? {}), ...DUAL_MODE_SESSION_PROPERTIES[name] },
      // `url` is required only in the stateless form.
      required: (params.required ?? []).filter((r) => r !== "url"),
    },
  };
}

/** The session result of a dual-mode call, or null when the call is the stateless (url) form. */
export async function sessionFormCall(name: string, args: Record<string, unknown>, opts: BrowserSessionToolOptions, callId: string): Promise<SessionToolResult | null> {
  if (!(DUAL_MODE_TOOL_NAMES as readonly string[]).includes(name)) return null;
  const manager = opts.getManager();
  if (!isSessionCall(manager, args)) return null;
  return executeSessionTool(manager, name as SessionToolName, args, { runId: opts.getRunId(), callId });
}

export function sessionToolRegistrations(opts: BrowserSessionToolOptions, wrap: (result: SessionToolResult) => ToolExecutionResult): ToolRegistration[] {
  return SESSION_TOOL_SCHEMAS.map((schema) =>
    defineTool({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      async execute(args, api) {
        const result = await executeSessionTool(opts.getManager(), schema.name as SessionToolName, (args ?? {}) as Record<string, unknown>, { runId: opts.getRunId(), callId: api.callId });
        return wrap(result);
      },
    }) as unknown as ToolRegistration,
  );
}
