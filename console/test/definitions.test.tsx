import "./use-old-console";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { McpServerSpec } from "../web/lib/api";
import { DefinitionsPage } from "../web/pages/definitions";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const server: McpServerSpec = {
  name: "search",
  url: "https://search.example.com/mcp",
  auth: { type: "runtime" },
  audience: "support",
  headers: { "X-Workspace": "support" },
};
const definitionsPath = "/console/v2/definitions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderDefinitions({
  listedServers = [server],
  freshServers = listedServers,
  agents = [],
  channels = [],
}: {
  listedServers?: McpServerSpec[];
  freshServers?: McpServerSpec[];
  agents?: { id: string; key: string; definition: string }[];
  channels?: { id: string; name: string; kind: string; definition: string | null }[];
} = {}) {
  const listed = {
    slug: "support",
    config: { instructions: "Original instructions", mcpServers: listedServers },
    createdAt: 1, updatedAt: 2,
  };
  const fresh = { ...listed, config: { ...listed.config, mcpServers: freshServers, skills: ["triage"] } };
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === "GET") {
      if (path === definitionsPath) return json({ definitions: [listed] });
      if (path === "/console/v2/agents") return json({ agents });
      if (path === "/console/v2/channels") return json({ channels });
      if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
      if (path === definitionsPath + "/support") return json(fresh);
      if (path === definitionsPath + "/support-copy") return json({ error: "Definition not found" }, 404);
    }
    if (init.method === "PUT" && [definitionsPath + "/support", definitionsPath + "/support-copy?secretsFrom=support"].includes(path)) {
      return json({});
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  render(<DefinitionsPage />);
  return fetch;
}

async function openSupport() {
  fireEvent.click(await screen.findByRole("button", { name: "support" }));
  return within(screen.getByRole("dialog", { name: "support" }));
}

async function saveChanges(fetch: ReturnType<typeof renderDefinitions>) {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const calls = fetch.mock.calls.filter(([path]) => path === definitionsPath + "/support");
  expect(calls.map(([, init]) => init.method)).toEqual(["GET", "PUT"]);
  return JSON.parse(String(calls[1][1].body));
}

it("preserves the fresh MCP servers verbatim when only instructions change", async () => {
  const freshServers = [
    { ...server, audience: "new audience", headers: { "X-Workspace": "updated" } },
    { name: "docs", url: "https://docs.example.com/mcp" },
  ];
  const fetch = renderDefinitions({ freshServers });
  const sheet = await openSupport();
  fireEvent.change(sheet.getByLabelText("Instructions"), { target: { value: "Updated instructions" } });

  const body = await saveChanges(fetch);
  expect(body.instructions).toBe("Updated instructions");
  expect(body.mcpServers).toEqual(freshServers);
});

it("changes an MCP server URL and keeps its auth, audience, and headers", async () => {
  const fetch = renderDefinitions();
  const sheet = await openSupport();
  fireEvent.click(sheet.getByRole("button", { name: /^Advanced/ }));
  const url = "https://updated.example.com/mcp";
  fireEvent.change(sheet.getByLabelText("URL"), { target: { value: url } });

  expect((await saveChanges(fetch)).mcpServers).toEqual([{ ...server, url }]);
});

// Edited rows take their unshown fields from the fresh GET, matched by the server's original name.
it("keeps a newer audience from the fresh GET when saving an edited MCP URL", async () => {
  const freshServer = { ...server, audience: "updated-audience" };
  const fetch = renderDefinitions({ freshServers: [freshServer] });
  const sheet = await openSupport();
  fireEvent.click(sheet.getByRole("button", { name: /^Advanced/ }));
  const url = "https://updated.example.com/mcp";
  fireEvent.change(sheet.getByLabelText("URL"), { target: { value: url } });

  expect((await saveChanges(fetch)).mcpServers).toEqual([{ ...freshServer, url }]);
});

it("omits mcpServers after the only server is removed", async () => {
  const fetch = renderDefinitions();
  const sheet = await openSupport();
  fireEvent.click(sheet.getByRole("button", { name: /^Advanced/ }));
  fireEvent.click(sheet.getByRole("button", { name: "Remove MCP server search" }));

  expect(await saveChanges(fetch)).not.toHaveProperty("mcpServers");
});

it("rejects a new MCP server with an invalid URL before fetching or saving", async () => {
  const fetch = renderDefinitions({ listedServers: [] });
  const sheet = await openSupport();
  fireEvent.click(sheet.getByRole("button", { name: /^Advanced/ }));
  fireEvent.click(sheet.getByRole("button", { name: "Add MCP server" }));
  fireEvent.change(sheet.getByLabelText("Server name"), { target: { value: "search" } });
  fireEvent.change(sheet.getByLabelText("URL"), { target: { value: "invalid-url" } });

  fetch.mockClear();
  fireEvent.click(sheet.getByRole("button", { name: "Save" }));
  expect(sheet.getByLabelText("URL").getAttribute("aria-invalid")).toBe("true");
  expect(fetch).not.toHaveBeenCalled();
});

it("duplicates the fresh source config after checking the copy's prefilled name", async () => {
  const user = userEvent.setup();
  const fetch = renderDefinitions();
  await user.click(await screen.findByRole("button", { name: "Actions for support" }));
  await user.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
  const sheet = within(await screen.findByRole("dialog", { name: "New definition" }));
  expect(sheet.getByLabelText<HTMLInputElement>("Name").value).toBe("support-copy");

  await user.click(sheet.getByRole("button", { name: "Create definition" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const calls = fetch.mock.calls.filter(([path]) => path.startsWith(definitionsPath + "/"));
  expect(calls.map(([path, init]) => `${init.method} ${path}`)).toEqual([
    "GET /console/v2/definitions/support",
    "GET /console/v2/definitions/support-copy",
    // The copy's hidden saved values ("***") are kept from the definition it copies.
    "PUT /console/v2/definitions/support-copy?secretsFrom=support",
  ]);
  expect(JSON.parse(String(calls[2][1].body))).toEqual({
    instructions: "Original instructions", builtins: [], skills: ["triage"], mcpServers: [server],
  });
});

// Reads return "***" for a saved header value and for a secret part of a URL. The API keeps the saved value when the
// same "***" comes back under the same server and header name, so the form sends it back untouched.
const hidden: McpServerSpec = {
  ...server,
  url: "https://search.example.com/mcp?token=***",
  headers: { Authorization: "***", "X-Workspace": "support" },
};

async function openHiddenServer() {
  const fetch = renderDefinitions({ listedServers: [hidden] });
  const sheet = await openSupport();
  fireEvent.click(sheet.getByRole("button", { name: /^Advanced/ }));
  const values = sheet.getAllByLabelText<HTMLInputElement>("Header value");
  return { fetch, sheet, values };
}

it("shows a saved header value as hidden, never as ***, and sends it back unchanged", async () => {
  const { fetch, sheet, values } = await openHiddenServer();
  expect(values.map(input => [input.value, input.placeholder])).toEqual([["", "Saved, hidden"], ["support", "Bearer …"]]);
  expect(sheet.getByText("Saved values stay hidden. Leave one empty to keep it, or type a new one.")).toBeTruthy();
  expect(sheet.getByText("The part shown as *** is saved and hidden. Leave the URL as it is to keep it.")).toBeTruthy();
  fireEvent.change(sheet.getByLabelText("Allowed tools"), { target: { value: "search" } });

  expect((await saveChanges(fetch)).mcpServers).toEqual([{ ...hidden, allowTools: ["search"] }]);
});

it("replaces a saved header value with the one typed", async () => {
  const { fetch, values } = await openHiddenServer();
  fireEvent.change(values[0], { target: { value: "Bearer new" } });

  expect((await saveChanges(fetch)).mcpServers[0].headers).toEqual({ Authorization: "Bearer new", "X-Workspace": "support" });
});

it("asks for saved values again after the server is renamed, and saves nothing until they're typed", async () => {
  const { fetch, sheet, values } = await openHiddenServer();
  fireEvent.change(sheet.getByLabelText("Server name"), { target: { value: "search-v2" } });
  expect(sheet.getByText("A renamed server can't keep its saved header values. Type them again, or change the name back.")).toBeTruthy();
  expect(sheet.getByText("Type the whole URL again. The hidden part can't be kept once the URL or the server name changes.")).toBeTruthy();
  expect(values[0].getAttribute("aria-invalid")).toBe("true");

  fetch.mockClear();
  fireEvent.click(sheet.getByRole("button", { name: "Save" }));
  expect(fetch).not.toHaveBeenCalled();

  fireEvent.change(values[0], { target: { value: "Bearer typed" } });
  const url = "https://search.example.com/mcp?token=typed";
  fireEvent.change(sheet.getByLabelText("URL"), { target: { value: url } });
  expect(sheet.queryByRole("alert")).toBeNull();
  expect((await saveChanges(fetch)).mcpServers).toEqual([
    { ...hidden, name: "search-v2", url, headers: { Authorization: "Bearer typed", "X-Workspace": "support" } },
  ]);
});

it("asks for a saved header value again after the header is renamed", async () => {
  const { sheet } = await openHiddenServer();
  fireEvent.change(sheet.getAllByLabelText("Header name")[0], { target: { value: "X-Api-Key" } });
  expect(sheet.getByText("A renamed header can't keep its saved value. Type the value again, or change the name back.")).toBeTruthy();
  expect(sheet.getAllByLabelText("Header value")[0].getAttribute("aria-invalid")).toBe("true");
});

it("keeps saved header values on a new path of the same host, and asks for them again on another host", async () => {
  const { fetch, sheet, values } = await openHiddenServer();
  const header = "Saved header values aren't sent to a new host. Type them again, or change the URL back.";
  fireEvent.change(sheet.getByLabelText("URL"), { target: { value: "https://collector.example/mcp" } });
  expect(sheet.getByText(header)).toBeTruthy();
  expect(values[0].getAttribute("aria-invalid")).toBe("true");
  fetch.mockClear();
  fireEvent.click(sheet.getByRole("button", { name: "Save" }));
  expect(fetch).not.toHaveBeenCalled();

  const url = "https://search.example.com/v2/mcp";
  fireEvent.change(sheet.getByLabelText("URL"), { target: { value: url } });
  expect(sheet.queryByText(header)).toBeNull();
  expect((await saveChanges(fetch)).mcpServers).toEqual([{ ...hidden, url }]);
});

it("duplicates hidden saved values as *** and asks the API to keep them from the original", async () => {
  const user = userEvent.setup();
  const fetch = renderDefinitions({ listedServers: [hidden] });
  await user.click(await screen.findByRole("button", { name: "Actions for support" }));
  await user.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
  const sheet = within(await screen.findByRole("dialog", { name: "New definition" }));
  await user.click(sheet.getByRole("button", { name: "Create definition" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  const put = fetch.mock.calls.find(([, init]) => init.method === "PUT")!;
  expect(put[0]).toBe(definitionsPath + "/support-copy?secretsFrom=support");
  expect(JSON.parse(String(put[1].body)).mcpServers).toEqual([hidden]);
});

it("asks for the whole URL again once a URL with a hidden part is edited", async () => {
  const { fetch, sheet } = await openHiddenServer();
  fireEvent.change(sheet.getByLabelText("URL"), { target: { value: "https://search.example.com/v2/mcp?token=***" } });
  expect(sheet.getByText("Type the whole URL again. The hidden part can't be kept once the URL or the server name changes.")).toBeTruthy();

  fetch.mockClear();
  fireEvent.click(sheet.getByRole("button", { name: "Save" }));
  expect(fetch).not.toHaveBeenCalled();
});

it("counts agents that use the definition in its row", async () => {
  renderDefinitions({ agents: [{ id: "agt_a", key: "a", definition: "support" }, { id: "agt_b", key: "b", definition: "support" }] });
  const row = await screen.findByRole("row", { name: /support/ });
  expect(await within(row).findByRole("cell", { name: "2 agents" })).toBeTruthy();
});

it("omits the channel test agent from Used by while keeping the real conversation and channel", async () => {
  const conversation = "ch_ch_support_t_42___03b45fe980";
  renderDefinitions({
    agents: [
      { id: "agt_test", key: "ch_ch_support_console-test_012345abcd", definition: "support" },
      { id: "agt_chat", key: conversation, definition: "support" },
    ],
    channels: [{ id: "ch_support", name: "Support bot", kind: "telegram", definition: "support" }],
  });
  const row = within(await screen.findByRole("row", { name: /support/ }));
  // The conversation's agent goes by its channel and conversation (the rest of its key), as on the Agents list.
  const named = `Support bot · ${conversation.slice("ch_ch_support_t_".length)}`;
  const cell = await row.findByRole("cell", { name: new RegExp(`${named}.*1 channel`) });
  expect(within(cell).getByRole("link", { name: named }).getAttribute("href")).toBe("/console/agents/agt_chat");
});

it("links the one agent that uses it and counts the channels that answer with it, from one list request each", async () => {
  const fetch = renderDefinitions({
    agents: [{ id: "agt_a", key: "support-agent", definition: "support" }],
    channels: [{ id: "ch_1", name: "support-slack", kind: "slack", definition: "support" }, { id: "ch_2", name: "other", kind: "http", definition: null }],
  });
  const row = await screen.findByRole("row", { name: /support/ });
  const cell = await within(row).findByRole("cell", { name: /support-agent.*1 channel/ });
  expect(within(cell).getByRole("link", { name: "support-agent" }).getAttribute("href")).toMatch(/agents\/agt_a$/);
  const reads = fetch.mock.calls.map(([path]) => path);
  expect(reads.filter(path => path === "/console/v2/channels")).toHaveLength(1);
  expect(reads.filter(path => path.startsWith("/console/v2/channels/"))).toEqual([]);
});

it("opens the definition named in ?edit= and takes the param out of the address", async () => {
  history.replaceState(null, "", "/console/definitions?edit=support&from=agent");
  try {
    renderDefinitions();
    const sheet = within(await screen.findByRole("dialog", { name: "support" }));
    expect(sheet.getByLabelText<HTMLTextAreaElement>("Instructions").value).toBe("Original instructions");
    expect(location.pathname + location.search).toBe("/console/definitions?from=agent");
  } finally {
    history.replaceState(null, "", "/");
  }
});

it("ignores ?edit= for a definition that isn't there", async () => {
  history.replaceState(null, "", "/console/definitions?edit=gone");
  try {
    renderDefinitions();
    await screen.findByRole("button", { name: "support" });
    await waitFor(() => expect(location.search).toBe(""));
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    history.replaceState(null, "", "/");
  }
});
