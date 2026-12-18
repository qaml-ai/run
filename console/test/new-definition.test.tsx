import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderDefinitionSheet } from "./definition-sheet";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const listed = {
  slug: "support",
  config: { model: "openai/gpt-5", instructions: "Original", builtins: ["files" as const] },
  createdAt: 1,
  updatedAt: 2,
};

const previousUrl = location.href;

afterEach(() => {
  history.replaceState(null, "", previousUrl);
  cleanup();
  vi.unstubAllGlobals();
});

function renderDefinitions(slug: string, lookup = json(listed)) {
  const requests: { path: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/console/v2/agents") return json({ agents: [] });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v3/models?limit=100") {
      return json({ models: [{ id: "openai/gpt-5", provider: "openai", modelId: "gpt-5", available: true, input: ["text"], cost: { input: 1, output: 2 } }], nextCursor: null });
    }
    requests.push({ path, init });
    if (path === `/console/v2/definitions/${encodeURIComponent(slug)}`) {
      if (init.method === "GET") return lookup;
      if (init.method === "PUT") return json({});
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));

  history.replaceState(null, "", "/console/agents");
  renderDefinitionSheet(undefined, [listed]);
  return requests;
}

async function openNewDefinition(slug: string, lookup?: Response) {
  const requests = renderDefinitions(slug, lookup);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: slug } });
  return { requests, create: screen.getByRole<HTMLButtonElement>("button", { name: "Create agent" }) };
}

it("blocks a listed slug even when the form is submitted directly and links to that agent", async () => {
  const { requests, create } = await openNewDefinition("support");
  expect(screen.getByText("An agent named support already exists.")).toBeTruthy();
  const edit = screen.getByRole("button", { name: "Edit it" });
  expect(create.disabled).toBe(true);
  fireEvent.submit(create.form!);
  expect(requests).toEqual([]);

  fireEvent.click(edit);
  await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
  expect(location.pathname).toBe("/console/agents");
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(location.pathname).toBe("/console/agents/support"));
  expect(requests).toEqual([]);
});

it("links to the agent for an unlisted slug found by the pre-create lookup", async () => {
  const existing = { ...listed, slug: "old-def", config: { ...listed.config, instructions: "Unlisted instructions" } };
  const { requests, create } = await openNewDefinition("old-def", json(existing));
  fireEvent.click(create);
  expect(await screen.findByText("An agent named old-def already exists.")).toBeTruthy();
  expect(create.disabled).toBe(true);
  expect(requests.map(({ path, init }) => `${init.method} ${path}`)).toEqual(["GET /console/v2/definitions/old-def"]);

  fireEvent.click(screen.getByRole("button", { name: "Edit it" }));
  await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
  expect(location.pathname).toBe("/console/agents");
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(location.pathname).toBe("/console/agents/old-def"));
  expect(requests).toHaveLength(1);
});

it("saves the dialog body and closes the dialog after a 404", async () => {
  const lookup = json({ error: { code: "definition_not_found", message: "Definition 'new-def' not found" } }, 404);
  const { requests, create } = await openNewDefinition("new-def", lookup);
  fireEvent.click(screen.getByLabelText("Model"));
  fireEvent.click(await screen.findByRole("option", { name: /gpt-5/ }));
  fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "New instructions" } });
  // A new definition starts with a new agent's tools, files and web_fetch.
  expect(screen.getByRole("checkbox", { name: /^files / }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("checkbox", { name: /^web_fetch / }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("checkbox", { name: /^web_fetch / }));
  fireEvent.click(create);

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(requests.map(({ path, init }) => `${init.method} ${path}`)).toEqual([
    "GET /console/v2/definitions/new-def",
    "PUT /console/v2/definitions/new-def",
  ]);
  expect(JSON.parse(String(requests[1].init.body))).toEqual({
    model: "openai/gpt-5", instructions: "New instructions", builtins: ["files" as const],
  });
});

it("shows a failed lookup and allows a retry without sending a PUT", async () => {
  const message = "Definition lookup failed";
  const { requests, create } = await openNewDefinition("new-def", json({ error: { code: "internal_error", message } }, 500));
  fireEvent.click(create);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(create.disabled).toBe(false);
  expect(requests.map(({ path, init }) => `${init.method} ${path}`)).toEqual(["GET /console/v2/definitions/new-def"]);
});

it("allows editing a listed definition without showing a slug conflict", async () => {
  renderDefinitionSheet(listed, [listed]);
  expect(screen.getByRole("dialog", { name: "Edit support" })).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Instructions").value).toBe("Original");
  expect(screen.queryByText(/already exists/)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(false);
});
