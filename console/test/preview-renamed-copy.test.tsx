import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Model } from "@/lib/api";
import { useOnboarding } from "@/lib/onboarding";
import { ChannelsPage } from "@/pages/channels";
import { TestPanel } from "@/pages/channels/activity";
import { CredentialsPage } from "@/pages/credential-store";
import { EvalsPage, SuggestedEvals } from "@/pages/evals";
import { ModelsPage } from "@/pages/models";
import { ReposPage } from "@/pages/repos";
import { GetStartedPage } from "@/pages/start";
import { TokensPage } from "@/pages/tokens";
import { agent, json, slack, stubAccount } from "./agent-fixtures";

const previousUrl = location.href;

beforeEach(() => {
  localStorage.setItem("camelrun.preview", "new-console");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem("camelrun.preview");
  history.replaceState(null, "", previousUrl);
});

it("offers session scopes on the first API key and describes the selected access", async () => {
  let scopes: string[] | undefined;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path !== "/console/v2/tokens") throw new Error(path);
    if (init.method === "POST") {
      scopes = JSON.parse(String(init.body)).scopes;
      return json({ token: "test-key" });
    }
    return json({ tokens: scopes ? [{ id: "key_1", name: "Deploys", prefix: "test", createdAt: 1, scopes }] : [] });
  }));
  render(<TokensPage role="admin" />);
  await screen.findByText(/Your server uses a key to start sessions and send them runs/);
  fireEvent.click(screen.getByRole("button", { name: "Create API key" }));
  const dialog = within(await screen.findByRole("dialog", { name: "New API key" }));
  fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Deploys" } });
  fireEvent.click(dialog.getByRole("radio", { name: /^Limited/ }));
  expect(dialog.getByRole("checkbox", { name: /^Manage sessions/, checked: true })).toBeTruthy();
  expect(dialog.getByRole("checkbox", { name: /^Read sessions/, checked: true })).toBeTruthy();
  expect(dialog.getByText("Read the files sessions keep.")).toBeTruthy();
  expect(dialog.getByText("Answer questions")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Create key" }));
  await screen.findByText(/It can only manage sessions, send runs and read sessions\./);
  expect(scopes).toEqual(["agent:admin", "agent:run", "agent:read"]);
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await screen.findByRole("cell", { name: "Manage sessions Send runs Read sessions" });
});

const model = (id: string, aliases?: string[]): Model => ({
  id, aliases, provider: "openai", modelId: id, input: ["text"], cost: { input: 1, output: 2 }, available: true,
});
const models = [
  model("openai/single"), model("openai/pair", ["pair"]), model("openai/main", ["main"]),
  model("openai/shared"), model("openai/unused"),
];
const definition = (slug: string, model?: string) => ({ slug, config: { model }, createdAt: 1, updatedAt: 1 });

function renderModels(readDefinitions = async () => json({ definitions: [] })) {
  let current: string | null = null;
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/console/v2/definitions") return readDefinitions();
    if (path === "/console/v2/agents?limit=200&order=id") return json({ agents: [agent("first"), agent("second")] });
    if (path === "/console/v2/providers") return json({ providers: [] });
    if (path === "/console/v2/providers/context") return json({ oauth: { configured: false } });
    if (path.startsWith("/console/v2/models")) return json(models);
    if (path === "/console/v2/me") return json({ defaultModel: current ?? "main" });
    if (path === "/console/v2/settings") {
      if (init.method === "PATCH") current = JSON.parse(String(init.body)).defaultModel;
      return json({
        defaultModel: current, platformDefaultModel: "main", effectiveDefaultModel: current ?? "main", defaultModelAvailable: true,
        agents: { followDefault: 1, ownModel: 2, ownModelInKeySet: 0 },
      });
    }
    throw new Error(path);
  });
  vi.stubGlobal("fetch", fetch);
  render(<ModelsPage />);
  return fetch;
}

it("links agents by model and alias, including followers of the effective default", async () => {
  renderModels(async () => json({ definitions: [
    definition("support", " openai/single "), definition("zulu", "pair"), definition("alpha", "openai/pair"),
    definition("alpha", "pair"), definition("fallback"), definition("follower", "camelrun/default"),
    ...["one", "two", "three"].map(slug => definition(slug, "openai/shared")),
  ] }));
  await screen.findByRole("columnheader", { name: /^Used by/ });
  const row = (id: string) => within(screen.getByText(id).closest("tr")!);
  const support = await row("openai/single").findByRole("link", { name: "support" });
  expect(support.getAttribute("href")).toBe("/console/agents/support");
  const pair = row("openai/pair").getByRole("cell", { name: /alpha/ });
  expect(pair.textContent).toBe("alpha, zulu");
  expect(within(pair).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
    "/console/agents/alpha", "/console/agents/zulu",
  ]);
  expect(row("openai/main").getAllByRole("link").map(link => link.textContent)).toEqual(["fallback", "follower"]);
  expect(row("openai/shared").getByText("3 agents")).toBeTruthy();
  expect(row("openai/unused").getByText("No agent uses it")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search models"), { target: { value: "missing" } });
  expect(screen.getByText(/^No available model matches/).closest("td")?.colSpan).toBe(5);
});

it("moves followers to the new default only after it is saved", async () => {
  renderModels(async () => json({ definitions: [definition("support")] }));
  const follower = () => screen.getByRole("link", { name: "support" }).closest("tr");
  await screen.findByRole("link", { name: "support" });
  fireEvent.click(screen.getByLabelText("Account default", { selector: "button" }));
  fireEvent.click(await screen.findByRole("option", { name: /^openai\/single/ }));
  expect(follower()?.textContent).toContain("openai/main");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved. Sessions that follow the default use it from their next run.");
  expect(follower()?.textContent).toContain("openai/single");
});

it("removes the loading column when the definitions request fails", async () => {
  const request = Promise.withResolvers<Response>();
  renderModels(() => request.promise);
  const row = (await screen.findByText("openai/single")).closest("tr")!;
  expect(screen.getByRole("columnheader", { name: /^Used by/ })).toBeTruthy();
  expect(row.cells[1].querySelector('[data-slot="skeleton"]')).toBeTruthy();
  request.resolve(Response.json({ error: { message: "Unavailable" } }, { status: 500 }));
  await waitFor(() => expect(screen.queryByRole("columnheader", { name: /^Used by/ })).toBeNull());
  expect(row.cells).toHaveLength(4);
  expect(screen.queryByText("No agent uses it")).toBeNull();
});

it("skips the definitions request and column outside the preview", async () => {
  localStorage.removeItem("camelrun.preview");
  const fetch = renderModels();
  await screen.findByText("openai/single");
  expect(fetch).not.toHaveBeenCalledWith("/console/v2/definitions", expect.anything());
  expect(screen.queryByRole("columnheader", { name: /^Used by/ })).toBeNull();
});

it("counts sessions with their own model and links to their settings in the switch dialog", async () => {
  renderModels();
  await screen.findByText("2 sessions have a model of their own.");
  fireEvent.click(screen.getByRole("button", { name: "Switch 2 to the default" }));
  const dialog = within(await screen.findByRole("alertdialog", { name: "Switch 2 sessions to the account default?" }));
  fireEvent.click(await dialog.findByRole("button", { name: "Show the 2 sessions" }));
  expect((await dialog.findByRole("link", { name: "first" })).getAttribute("href")).toBe("/console/sessions/agt_first/settings");
});

it("counts sessions using a repository and links a single session by ID", async () => {
  const repos = ["shared", "private"].map(repoId => ({
    repoId, name: repoId, lineage: "lin_1", defaultRef: "refs/heads/main", commit: "abc1234567", createdAt: 1,
  }));
  stubAccount([agent("alpha", { repoId: "shared" }), agent("beta", { repoId: "shared" }), agent("solo", { repoId: "private" })], {
    extra: path => path === "/console/v2/repos" ? json({ repos }) : undefined,
  });
  render(<ReposPage />);
  await screen.findByRole("cell", { name: "2 sessions" });
  expect(screen.getByRole("link", { name: "solo" }).getAttribute("href")).toBe("/console/sessions/agt_solo");
});

it("links a channel's agent and offers agents and session setups in Answers with", async () => {
  const user = userEvent.setup();
  stubAccount([agent("triage", { definition: "support-agent" })], {
    extra: path => path === "/console/v2/definitions" ? json({ definitions: [definition("support-agent")] }) : undefined,
  });
  render(<ChannelsPage />);
  expect((await screen.findByRole("link", { name: slack.definition! })).getAttribute("href")).toBe("/console/agents/support-agent");
  await user.click(screen.getByRole("button", { name: "Add channel" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
  await user.click(sheet.getByRole("radio", { name: /^Slack/ }));
  expect(sheet.getByText("Each conversation gets its own session of the agent you pick, with its model, instructions and tools. A channel can't answer in a session you already have.")).toBeTruthy();
  await user.click(sheet.getByRole("button", { name: /^Advanced/ }));
  await sheet.findByText("One session per thread");
  await user.click(sheet.getByLabelText("Answers with"));
  const popup = within(await screen.findByRole("dialog", { name: "Agents and sessions" }));
  expect(popup.getByRole("option", { name: /^Default model only/ }).textContent).toBe("Default model only · no instructions or tools");
  expect(within(popup.getByRole("group", { name: "Agents" })).getByRole("option").textContent).toBe("support-agent · 1 session");
  expect(popup.getByRole("group", { name: "Copy a session's setup" })).toBeTruthy();
});

it("explains sessions in the Get started band", async () => {
  history.replaceState(null, "", "/console/start");
  stubAccount([], { extra: path => {
    if (path === "/console/v2/tokens") return json({ tokens: [] });
    if (path === "/console/v2/usage?days=90") return json({ days: [] });
  } });
  function Start() {
    return <GetStartedPage onboarding={useOnboarding()} />;
  }
  render(<Start />);
  await screen.findByText("An agent is a model with your instructions and tools. Each session is one conversation with it, with its own memory and files.");
});

it("preserves the run query when opening a channel test session", async () => {
  vi.stubGlobal("fetch", async () => json({ agentId: "agt_test", runId: "run_1", status: "completed", ms: 5 }));
  render(<TestPanel channel={slack} onTested={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Test message"), { target: { value: "hello" } });
  fireEvent.click(screen.getByRole("button", { name: "Send test" }));
  const link = await screen.findByRole("link", { name: "Open run" });
  expect(link.getAttribute("href")).toBe("/console/sessions/agt_test/runs?run=run_1");
});

it("points the account-wide Improve view to the session list", async () => {
  history.replaceState(null, "", "/console/evals?view=improve");
  vi.stubGlobal("fetch", async () => json({ improvements: [] }));
  render(<EvalsPage />);
  await screen.findByText("No changes to review");
  const link = screen.getByRole("link", { name: "session’s Evals tab" });
  expect(link.getAttribute("href")).toBe("/console/sessions");
  expect(link.parentElement?.textContent).toBe("To scan recent runs, open a session’s Evals tab, then select Improve.");
});

it("translates only agent and definition scopes in the credential audit", async () => {
  const credential = { id: "crd_a", key: "audit", envName: "AUDIT", allowedHosts: ["audit.example.com"] };
  const events = ["agent:my:job", "definition:support", "account"].map((scope, id) => ({ id, scope, action: "attach", at: 1 }));
  vi.stubGlobal("fetch", async (path: string) => json(path.endsWith("/audit?limit=10") ? { events }
    : path.endsWith("/audit") ? credential : { credentials: [credential] }));
  render(<CredentialsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "audit" }));
  await screen.findByText(/attach session my:job/);
  expect(screen.getByText(/attach agent support/)).toBeTruthy();
  expect(screen.getByText(/attach account/)).toBeTruthy();
});

it.each([
  { target: { definitionSlug: "shop" }, subject: "agent shop", audience: "This affects new sessions of this agent. Existing sessions keep their settings." },
  { target: { agent: "agt_1" }, subject: "session agt_1", audience: "This affects this session's future runs." },
])("names $subject and its audience when reviewing a change", async ({ target, subject, audience }) => {
  const change = {
    id: "chg_1", kind: "instructions", state: "applied", lifecycle: "Applied", revision: 1, configHash: "hash",
    target, reason: "Order lookup failed", risk: "Extra questions", benefit: "Fewer unsupported claims",
    patch: { instructions: "Verify the order first." }, evidence: [], canUndo: true, confirmation: "review",
  };
  vi.stubGlobal("fetch", async (path: string) => json(path.endsWith("/chg_1") ? change : { improvements: [change] }));
  if (target.definitionSlug) {
    history.replaceState(null, "", "/console/evals?definitionSlug=shop&view=improve");
    render(<EvalsPage />);
    expect(screen.getByText(/^From sessions of/).textContent).toBe("From sessions of shop.");
  } else {
    history.replaceState(null, "", "/console/sessions/agt_1/evals?view=improve");
    render(<SuggestedEvals agent={target.agent} />);
  }
  fireEvent.click(await screen.findByText(change.reason));
  const sheet = within(await screen.findByRole("dialog", { name: `Applied · ${subject}` }));
  fireEvent.click(sheet.getByRole("button", { name: "Undo" }));
  const confirm = await screen.findByRole("alertdialog", { name: `Undo for ${subject}?` });
  expect(confirm.textContent).toContain(audience);
});
