import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAgentPreviews } from "@/lib/agent-previews";
import { agent, json } from "./agent-fixtures";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("loads the last reply from history and drops table cells from prose", async () => {
  const row = agent("queue-reviewer");
  vi.stubGlobal("fetch", vi.fn(async () => json({
    messages: [
      { role: "user", content: { text: "Status?" } },
      { role: "assistant", content: { text: "Current queue:\n\n| Queue | Open |\n|---|---|\n| billing | 14 |\n\nAll good." } },
    ],
  })));
  const { result } = renderHook(() => useAgentPreviews([row]));
  await waitFor(() => expect(result.current[row.id]).toBe("Current queue: All good."));
  expect(fetch).toHaveBeenCalledWith("/console/v2/agents/" + row.id + "/history?before=latest&limit=6", expect.anything());
});
