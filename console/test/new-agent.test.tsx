import "./use-old-console";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsPage } from "../web/pages/agents";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const listed = {
  id: "agt_1", key: "support-bot", model: "openai/gpt-5", repoId: null, branch: "refs/heads/main",
  definition: null, running: false, createdAt: 1, updatedAt: 2,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

async function openNewAgent(name: string, lookup: Response) {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/console/v2/agents") return json({ agents: [listed] });
    if (path.includes("/history?")) return json({ messages: [] });
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v2/definitions") return json({ definitions: [] });
    if (path === "/console/v2/repos") return json({ repos: [] });
    // The list reads channel names once, to name the agents channels make.
    if (path === "/console/v2/channels") return json({ channels: [] });
    requests.push(`${init.method} ${path}`);
    if (path === `/console/v2/agents/${encodeURIComponent(name)}`) {
      if (init.method === "GET") return lookup;
      if (init.method === "PUT") return json({ id: "agt_new" });
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));

  render(<AgentsPage />);
  await screen.findByRole("link", { name: listed.key });
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: name } });
  return { requests, create: screen.getByRole<HTMLButtonElement>("button", { name: "Create agent" }) };
}

it("blocks a listed agent's key even when the form is submitted directly", async () => {
  const { requests, create } = await openNewAgent("support-bot", json(listed));
  expect(screen.getByText("An agent named support-bot already exists.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open it" }).getAttribute("href")).toBe("/console/agents/agt_1");
  expect(create.disabled).toBe(true);
  fireEvent.submit(create.form!);
  expect(requests).toEqual([]);
});

it("links to an unlisted agent found by the pre-create lookup", async () => {
  const { requests, create } = await openNewAgent("old-bot", json({ ...listed, id: "agt_9", key: "old-bot" }));
  fireEvent.click(create);
  expect(await screen.findByText("An agent named old-bot already exists.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open it" }).getAttribute("href")).toBe("/console/agents/agt_9");
  expect(create.disabled).toBe(true);
  expect(requests).toEqual(["GET /console/v2/agents/old-bot"]);
});

it("creates a free name after a 404 and opens the returned agent id", async () => {
  const lookup = json({ error: { code: "agent_not_found", message: "Agent 'new-bot' not found" } }, 404);
  const { requests, create } = await openNewAgent("new-bot", lookup);
  fireEvent.click(create);
  await waitFor(() => expect(location.pathname).toBe("/console/agents/agt_new"));
  expect(requests).toEqual(["GET /console/v2/agents/new-bot", "PUT /console/v2/agents/new-bot"]);
});

it("starts on the account default, names its model, and sends no model so the agent follows it", async () => {
  const lookup = json({ error: { code: "agent_not_found", message: "Agent 'new-bot' not found" } }, 404);
  const { create } = await openNewAgent("new-bot", lookup);
  const field = screen.getByLabelText("Model");
  await waitFor(() => expect(field.textContent).toBe("Account default (azure/gpt-6.1-terra)"));
  // Already the default: nothing to clear back to.
  expect(screen.queryByRole("button", { name: "Use the account default" })).toBeNull();
  fireEvent.click(create);
  await waitFor(() => expect(location.pathname).toBe("/console/agents/agt_new"));
  const put = vi.mocked(fetch).mock.calls.find(([path, init]) => path === "/console/v2/agents/new-bot" && init?.method === "PUT");
  expect(JSON.parse(String(put?.[1]?.body))).not.toHaveProperty("model");
});

it("shows a failed lookup and allows a retry without sending a PUT", async () => {
  const message = "Agent lookup failed";
  const { requests, create } = await openNewAgent("new-bot", json({ error: { code: "internal_error", message } }, 500));
  fireEvent.click(create);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(create.disabled).toBe(false);
  expect(requests).toEqual(["GET /console/v2/agents/new-bot"]);
});
