import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { renderDefinitionSheet } from "./definition-sheet";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const listed = {
  slug: "support",
  config: { model: "openai/gpt-5", instructions: "Original", builtins: ["files" as const], spendLimitUsd: 10 },
  createdAt: 1,
  updatedAt: 2,
};
const unshown = {
  skills: ["triage"],
  tools: [{ name: "lookup", url: "https://example.com/lookup", headers: { "X-Workspace": "support" } }],
  dreaming: { enabled: true, idleSeconds: 600 },
  // Accepted for compatibility and inert: the form doesn't show it, so saving keeps it as it was.
  idleTtlSeconds: 3600,
};
const fresh = { ...listed, config: { ...listed.config, ...unshown, model: undefined, modelNeedsChoosing: "legacy-model" } };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function editDefinition(detail = json(fresh)) {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/console/v2/definitions") return json({ definitions: [listed] });
    if (path === "/console/v2/agents") return json({ agents: [] });
    if (path === "/console/v2/channels") return json({ channels: [] });
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    if (path === "/console/v2/definitions/support") {
      requests.push(init);
      if (init.method === "GET") return detail;
      if (init.method === "PUT") return json({});
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  renderDefinitionSheet(listed);
  return requests;
}

it("saves edited instructions alongside the unshown fields from the fresh definition", async () => {
  const requests = await editDefinition();
  expect(screen.getByLabelText("Model").textContent).toContain("openai/gpt-6.2-sol");
  fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "Updated" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(requests.map(request => request.method)).toEqual(["GET", "PUT"]);
  expect(JSON.parse(String(requests[1].body))).toEqual({ ...listed.config, ...unshown, model: "openai/gpt-6.2-sol", instructions: "Updated" });
});

it("merges a new sandbox size into the latest agent environment", async () => {
  const sandbox = { prewarm: "never", idleTimeoutSeconds: 90, packages: { pip: ["requests"] } };
  const requests = await editDefinition(json({ ...fresh, config: { ...fresh.config, sandbox } }));
  await userEvent.click(await screen.findByLabelText("Sandbox size"));
  await userEvent.click(await screen.findByRole("option", { name: "Custom" }));
  fireEvent.change(screen.getByLabelText("vCPU"), { target: { value: "5.5" } });
  fireEvent.change(screen.getByLabelText("Memory (MiB)"), { target: { value: "20480" } });
  fireEvent.change(screen.getByLabelText("Disk (MB)"), { target: { value: "32000" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(JSON.parse(String(requests[1].body)).sandbox).toEqual({
    ...sandbox, instanceType: { vcpu: 5.5, memoryMib: 20480, diskMb: 32000 },
  });
});

it("omits cleared fields and keeps the migration marker when saving without a model", async () => {
  const requests = await editDefinition();
  fireEvent.click(screen.getByRole("button", { name: /^Advanced/ }));
  fireEvent.change(screen.getByLabelText(/^Helper agent spend limit/), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Use the account default" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(requests.map(request => request.method)).toEqual(["GET", "PUT"]);
  expect(JSON.parse(String(requests[1].body))).toEqual({
    instructions: "Original", builtins: ["files" as const], modelNeedsChoosing: "legacy-model", ...unshown,
  });
});

it("has no Sleep after field: idleTtlSeconds does nothing", async () => {
  await editDefinition();
  fireEvent.click(screen.getByRole("button", { name: /^Advanced/ }));
  expect(screen.getByRole("button", { name: /^Advanced/ }).textContent).toMatch(/· helper agent spend limit, model key set, MCP servers$/);
  expect(screen.queryByLabelText("Sleep after")).toBeNull();
});

it("shows the lookup error and skips the PUT if the definition was deleted", async () => {
  const message = "Definition 'support' not found";
  const requests = await editDefinition(json({ error: { code: "definition_not_found", message } }, 404));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  expect(await screen.findByText(message)).toBeTruthy();
  expect(requests.map(request => request.method)).toEqual(["GET"]);
});
