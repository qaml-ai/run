import "./use-old-console";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { NavigationPrompt } from "../web/components/navigation-prompt";
import { SheetEditsProvider, useSheetEdits, useSheetGuard } from "../web/components/sheet-guard";
import { Input } from "../web/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "../web/components/ui/sheet";
import type { Channel } from "../web/lib/api";
import { navigate } from "../web/lib/router";
import { AgentsPage } from "../web/pages/agents";
import { ChannelsPage } from "../web/pages/channels";
import { DefinitionsPage } from "../web/pages/definitions";

// O23, O24: Escape, a click outside and the close button ask before a sheet drops unsaved edits, with the prompt
// leaving a page uses. Cancel closes without asking; leaving the page asks too.

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const limits = { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 };
const telegram: Channel = {
  id: "ch_aaaaaaaaaaaaaaaaaaaa", kind: "telegram", adapter: "telegram", name: "Support bot", definition: "support",
  outboundUrl: null, createdAt: 1, scope: "thread", access: { mode: "owner", allow: [], approvers: [], owner: "42" },
  limits, settings: {}, account: { username: "support_bot" }, status: "active", credentials: { botToken: "1234:…abcd" },
  webhookUrl: "https://run.example.com/v2/channels/ch_aaaaaaaaaaaaaaaaaaaa/inbound",
};
const definition = { slug: "support", config: { instructions: "Original", builtins: ["files"] }, createdAt: 1, updatedAt: 2 };
const agent = {
  id: "agt_1", key: "support-bot", model: "openai/gpt-5", repoId: null, branch: "refs/heads/main",
  definition: null, running: false, createdAt: 1, updatedAt: 2,
};

const writes: string[] = [];

function stubApi() {
  writes.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method !== "GET") writes.push(`${method} ${path}`);
    if (path === "/console/v2/agents") return json({ agents: [agent] });
    if (path === "/console/v2/channels") return json({ channels: [telegram] });
    if (path === `/console/v2/channels/${telegram.id}`) return json(telegram);
    if (path === "/console/v2/definitions") return json({ definitions: [definition] });
    if (path === "/console/v2/definitions/support") return json(definition);
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v2/repos") return json({ repos: [] });
    if (path.includes("/history?")) return json({ messages: [] });
    throw new Error(`Unexpected ${method} ${path}`);
  }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

const prompt = () => screen.queryByRole("alertdialog", { name: "Discard unsaved changes?" });
const escape = () => userEvent.keyboard("{Escape}");
const clickOutside = () => userEvent.click(document.querySelector<HTMLElement>("[data-slot=sheet-overlay]")!);

it("New agent: closes at once untouched, asks once a name is typed, and keeps it on Keep editing", async () => {
  stubApi();
  render(<AgentsPage />);
  await screen.findByRole("link", { name: agent.key });

  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  await screen.findByRole("dialog", { name: "New agent" });
  await escape();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull());
  expect(prompt()).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  const sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "draft-bot" } });
  await escape();
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  expect(asked.getByText("Your new agent hasn't been created.")).toBeTruthy();
  fireEvent.click(asked.getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(prompt()).toBeNull());
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("draft-bot");

  // A click outside asks too; Discard closes, and the next New agent starts empty.
  await clickOutside();
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  const again = within(await screen.findByRole("dialog", { name: "New agent" }));
  expect(again.getByLabelText<HTMLInputElement>("Name").value).toBe("");
});

it("New agent: Cancel asks too once something was typed, and the prompt covers the sheet", async () => {
  stubApi();
  render(<AgentsPage />);
  await screen.findByRole("link", { name: agent.key });
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  let sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull());
  expect(prompt()).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  fireEvent.change(sheet.getByLabelText(/^Instructions/), { target: { value: "Be brief." } });
  fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
  await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
  // Its own backdrop sits over the sheet, so nothing behind it takes a click.
  expect(document.querySelector("[data-slot=alert-dialog-overlay]")).toBeTruthy();
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull());
});

it("New agent: Back while creating waits without asking, and the agent opens when it's made", async () => {
  stubApi();
  let finish!: () => void;
  const made = new Promise<void>(resolve => { finish = resolve; });
  const base = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (path, init) => {
    if (path === "/console/v2/agents/slow-bot") {
      if (!init?.method || init.method === "GET") return json({ error: { code: "agent_not_found", message: "not found" } }, 404);
      await made;
      return json({ id: "agt_slow" });
    }
    return base(path, init);
  });
  history.replaceState(null, "", "/console/usage");
  render(<><AgentsPage /><NavigationPrompt /></>);
  navigate("agents");
  await screen.findByRole("link", { name: agent.key });
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  const sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "slow-bot" } });
  fireEvent.click(sheet.getByRole("button", { name: "Create agent" }));
  await waitFor(() => expect(sheet.getByRole<HTMLButtonElement>("button", { name: "Create agent" }).disabled).toBe(true));

  history.back();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(prompt()).toBeNull();
  expect(location.pathname).toBe("/console/agents");
  finish();
  await waitFor(() => expect(location.pathname).toBe("/console/agents/agt_slow"));
  expect(prompt()).toBeNull();
});

it("New agent: leaving the page with edits asks with the same words, and Keep editing stays", async () => {
  stubApi();
  history.replaceState(null, "", "/console/agents");
  render(<><AgentsPage /><NavigationPrompt /></>);
  await screen.findByRole("link", { name: agent.key });
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  const sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "draft-bot" } });

  navigate("usage");
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  expect(asked.getByText("Your new agent hasn't been created.")).toBeTruthy();
  fireEvent.click(asked.getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(prompt()).toBeNull());
  expect(location.pathname).toBe("/console/agents");
  expect(screen.getByRole("dialog", { name: "New agent" })).toBeTruthy();
});

it("Edit definition: the close button asks once something changed, and Discard saves nothing", async () => {
  stubApi();
  render(<DefinitionsPage />);
  fireEvent.click(await screen.findByRole("button", { name: definition.slug }));
  const sheet = within(await screen.findByRole("dialog", { name: definition.slug }));
  fireEvent.change(sheet.getByLabelText("Instructions"), { target: { value: "Changed" } });
  fireEvent.click(sheet.getByRole("button", { name: "Close" }));
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  expect(asked.getByText("Your edits to support haven't been saved.")).toBeTruthy();
  fireEvent.click(asked.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: definition.slug })).toBeNull());
  expect(writes).toEqual([]);
});

it("Edit definition: changed back to how it was, it closes without asking", async () => {
  stubApi();
  render(<DefinitionsPage />);
  fireEvent.click(await screen.findByRole("button", { name: definition.slug }));
  const sheet = within(await screen.findByRole("dialog", { name: definition.slug }));
  fireEvent.change(sheet.getByLabelText("Instructions"), { target: { value: "Changed" } });
  fireEvent.change(sheet.getByLabelText("Instructions"), { target: { value: "Original" } });
  await escape();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: definition.slug })).toBeNull());
  expect(prompt()).toBeNull();
});

it("New definition: Escape asks once instructions are typed", async () => {
  stubApi();
  render(<DefinitionsPage />);
  await screen.findByRole("button", { name: definition.slug });
  fireEvent.click(screen.getAllByRole("button", { name: "New definition" })[0]);
  const sheet = within(await screen.findByRole("dialog", { name: "New definition" }));
  fireEvent.change(sheet.getByLabelText("Instructions"), { target: { value: "Be brief." } });
  await escape();
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  expect(asked.getByText("Your new definition hasn't been created.")).toBeTruthy();
});

it("Edit channel: a pasted token alone counts as an edit", async () => {
  stubApi();
  render(<ChannelsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Actions for Support bot" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
  await screen.findByRole("dialog", { name: "Edit Support bot" });
  await escape();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit Support bot" })).toBeNull());
  expect(prompt()).toBeNull();

  fireEvent.click(await screen.findByRole("button", { name: "Actions for Support bot" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const form = within(await screen.findByRole("dialog", { name: "Edit Support bot" }));
  fireEvent.click(form.getByRole("button", { name: /^Advanced/ }));
  fireEvent.change(form.getByLabelText(/^New bot token/), { target: { value: "123456789:AApasted" } });
  await clickOutside();
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  expect(asked.getByText("Your edits to Support bot haven't been saved.")).toBeTruthy();
  fireEvent.click(asked.getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(prompt()).toBeNull());
  expect(form.getByLabelText<HTMLInputElement>(/^New bot token/).value).toBe("123456789:AApasted");
  expect(writes).toEqual([]);
});

it("Add channel: picking a kind alone isn't an edit; a pasted token is", async () => {
  stubApi();
  render(<ChannelsPage />);
  await screen.findByText("Support bot");
  fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
  let sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
  fireEvent.click(sheet.getByRole("radio", { name: /^Telegram/ }));
  await escape();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add channel" })).toBeNull());
  expect(prompt()).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
  sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
  fireEvent.click(sheet.getByRole("radio", { name: /^Telegram/ }));
  fireEvent.change(sheet.getByLabelText("Bot token"), { target: { value: "123456789:AApasted" } });
  await escape();
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  expect(asked.getByText("Your new channel hasn't been added.")).toBeTruthy();
  fireEvent.click(asked.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add channel" })).toBeNull());
  expect(writes).toEqual([]);
});

it("New agent opened from agents?new=1: Back with edits asks, and Keep editing leaves the address as the page tidied it", async () => {
  stubApi();
  history.replaceState(null, "", "/console/usage");
  render(<><AgentsPage /><NavigationPrompt /></>);
  navigate("agents?new=1");
  const sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  await waitFor(() => expect(location.search).toBe(""));
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "draft-bot" } });

  history.back();
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  fireEvent.click(asked.getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(prompt()).toBeNull());
  // Not agents?new=1 again: creating and then going Back mustn't open New agent a second time.
  expect(location.pathname + location.search).toBe("/console/agents");
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("draft-bot");
});

it("Escape on the prompt keeps the sheet and its edits", async () => {
  stubApi();
  render(<AgentsPage />);
  await screen.findByRole("link", { name: agent.key });
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  const sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "draft-bot" } });
  await escape();
  await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
  await escape();
  await waitFor(() => expect(prompt()).toBeNull());
  expect(screen.getByRole("dialog", { name: "New agent" })).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("draft-bot");
});

it("New agent: a taken name's Open it asks only when more than the name was typed", async () => {
  stubApi();
  history.replaceState(null, "", "/console/agents");
  render(<><AgentsPage /><NavigationPrompt /></>);
  await screen.findByRole("link", { name: agent.key });
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  const sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
  fireEvent.change(sheet.getByLabelText(/^Instructions/), { target: { value: "Be brief." } });
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: agent.key } });
  fireEvent.click(sheet.getByRole("link", { name: "Open it" }));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(prompt()).toBeNull());
  expect(location.pathname).toBe("/console/agents");

  fireEvent.change(sheet.getByLabelText(/^Instructions/), { target: { value: "" } });
  fireEvent.click(sheet.getByRole("link", { name: "Open it" }));
  await waitFor(() => expect(location.pathname).toBe(`/console/agents/${agent.id}`));
  expect(prompt()).toBeNull();
});

it("Duplicate: an untouched copy closes at once", async () => {
  stubApi();
  render(<DefinitionsPage />);
  fireEvent.click(await screen.findByRole("button", { name: `Actions for ${definition.slug}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Duplicate/ }));
  await screen.findByRole("dialog", { name: "New definition" });
  await escape();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New definition" })).toBeNull());
  expect(prompt()).toBeNull();
});

function StepSheet({ onClose }: { onClose: () => void }) {
  const guard = useSheetGuard(false, onClose, "");
  return (
    <Sheet open onOpenChange={guard.onOpenChange}>
      <SheetContent>
        <SheetTitle>Channel</SheetTitle>
        {guard.prompt}
        <SheetEditsProvider value={guard.report}><KeysStep /></SheetEditsProvider>
        <button type="button" onClick={() => guard.confirm(onClose)}>Done</button>
      </SheetContent>
    </Sheet>
  );
}

function KeysStep() {
  const [key, setKey] = useState("");
  useSheetEdits(!!key.trim(), "The Slack keys you pasted aren't connected yet.");
  return <label>Bot token<Input value={key} onChange={event => setKey(event.target.value)} /></label>;
}

it("a step inside a sheet reports its own edits, with its own sentence, and Done asks too", async () => {
  const onClose = vi.fn();
  render(<StepSheet onClose={onClose} />);
  fireEvent.change(await screen.findByLabelText("Bot token"), { target: { value: "xoxb-1" } });
  await escape();
  const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
  expect(asked.getByText("The Slack keys you pasted aren't connected yet.")).toBeTruthy();
  fireEvent.click(asked.getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(prompt()).toBeNull());

  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Keep editing" }));
  await waitFor(() => expect(prompt()).toBeNull());
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText("Bot token"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(prompt()).toBeNull();
});
