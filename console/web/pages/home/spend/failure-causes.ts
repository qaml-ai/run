import type { FailureCause } from "../usage/model";

/**
 * A plain name for a failure cause, from its layer, category and tool. The Issues tab names issues; when its names
 * land, this should defer to them so one issue has one name everywhere.
 */
const withTool: Partial<Record<string, string>> = {
  timeout: "timed out",
  tool_execution: "failed",
  tool_denied: "was denied",
  mcp_error: "failed on its MCP server",
  browser_error: "hit a browser error",
  output_limit: "returned too much",
  rate_limit: "was rate limited",
  auth: "couldn't sign in",
  not_found: "found nothing",
  validation: "got invalid input",
};

const alone: Partial<Record<string, string>> = {
  auth: "Authentication failed",
  rate_limit: "Rate limited",
  quota_or_budget: "Out of credit or over the monthly cap",
  validation: "Invalid request",
  not_found: "Not found",
  conflict: "Conflicting request",
  timeout: "Timed out",
  context_length: "Conversation too long for the model",
  content_filter: "Blocked by the model's content filter",
  reasoning_required: "The model needed reasoning turned on",
  runaway_output: "The model's output ran away",
  output_limit: "Hit the output limit",
  model_unavailable: "Model unavailable",
  provider_error: "The model provider returned an error",
  tool_execution: "A tool failed",
  tool_denied: "A tool call was denied",
  sandbox_or_vm: "The sandbox failed",
  mcp_error: "An MCP server failed",
  browser_error: "The browser failed",
  admission_queue: "Waited in the queue too long",
  concurrency_limit: "Refused at your limit",
  crash_or_recovery: "The run crashed",
  cancelled: "Cancelled",
  delivery_failed: "The reply couldn't be delivered",
  upstream_unavailable: "A service it needed was unavailable",
  internal: "camelRun hit an internal error",
  unknown: "Unknown error",
};

const sentence = (category: string) => {
  const words = category.replaceAll("_", " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Unknown error";
};

export function causeName({ category, tool }: Pick<FailureCause, "category" | "tool">) {
  if (tool) return { tool, words: withTool[category] ?? `hit ${category.replaceAll("_", " ")}` };
  return { tool: "", words: alone[category] ?? sentence(category) };
}
