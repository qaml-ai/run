/** What went wrong, in two or three words, from a run's error code. Shown in red beside Failed. */
export function errorLabel(code: string | undefined): string {
  switch (code) {
    case undefined:
    case "":
      return "Error";
    case "admission_queue_timeout":
      return "Queue wait timed out";
    case "admission_queue_full":
      return "Queue full";
    case "model_error":
      return "Model error";
    case "tool_error":
      return "Tool error";
    case "output_limit_exceeded":
      return "Output limit reached";
    case "model_stream_stalled":
      return "Model stream stalled";
    case "tool_loop_detected":
      return "Tool loop stopped";
    case "runaway_output":
      return "Runaway output stopped";
    case "spend_limit_exceeded":
    case "run_spend_limit_exceeded":
      return "Spend limit reached";
    case "insufficient_balance":
    case "insufficient_credit":
      return "Out of credit";
    case "cancelled":
      return "Stopped";
    case "superseded":
      return "Replaced by a newer run";
    case "input_expired":
      return "No answer in time";
    case "mcp_server_unavailable":
      return "Tool server unreachable";
    case "delegate_timeout":
      return "Helper agent timed out";
    case "recovery_crash_loop":
      return "Kept crashing";
    default: {
      const words = code.replace(/[_-]+/g, " ").trim();
      return words.charAt(0).toUpperCase() + words.slice(1);
    }
  }
}
