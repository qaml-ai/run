import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { McpConnectProvider } from "@/components/mcp-connect";
import { McpNudge } from "@/components/mcp-nudge";
import { setAgentIndexAccount } from "@/lib/agent-index";
import { consumePreview } from "@/lib/preview";
import { navigate } from "@/lib/router";
import { agent } from "./agent-fixtures";

const account = "test";
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const failed = agent("catalog-sync", { latestRun: { id: "r1", status: "failed", at: 1 } });
const sessionAsk = "“Which of my agents cost\nthe most this week?”";

// The other quotes are invisible sizing copies. Only the last span is typed, with an empty span for the caret.
const quote = () => screen.getByRole("region", { name: /Ask Claude Code/ }).querySelector("div > p")!.lastElementChild!;
const caret = () => quote().querySelector("span:empty");

async function showCard(path: string, { preview = true, agents = [failed] } = {}) {
  history.replaceState(null, "", "/console/" + path);
  // The new console is the default, so the old one is the opt-out.
  localStorage.setItem("camelrun.preview:test", preview ? "new-console" : "off");
  consumePreview({ tenantId: account });
  setAgentIndexAccount(account);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), {
    media, matches: media === "(min-width: 64rem)",
  }));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ agents })));
  render(<McpConnectProvider account={account}><McpNudge account={account} eligible /></McpConnectProvider>);
  await tick(0);
  await tick(2_500);
  // Fix the per-character jitter at 40ms.
  vi.spyOn(Math, "random").mockReturnValue(0.5);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem("camelrun.preview:test");
  history.replaceState(null, "", "/");
});

it("holds the complete cost question without a caret on a preview session and starts typing when leaving", async () => {
  await showCard("sessions/s1");
  for (const ms of [0, 700, 60, 2_600, 30_000]) {
    await tick(ms);
    expect(quote().textContent).toBe(sessionAsk);
    expect(caret()).toBeNull();
    expect(quote().classList.contains("opacity-0")).toBe(false);
  }
  act(() => navigate("sessions"));
  expect(caret()).toBeTruthy();
  expect(quote().textContent).toBe("“");
  await tick(700);
  await tick(60);
  expect(quote().textContent).toBe("“W");
});

it("replaces a named ask for both readers and screen readers only on the session page", async () => {
  await showCard("sessions/s1");
  const card = screen.getByRole("region", { name: /Ask Claude Code/ });
  expect(quote().textContent).toBe(sessionAsk);
  expect(within(card).getByText("For example: “Which of my agents cost the most this week?”")).toBeTruthy();
  expect(card.textContent).not.toContain("catalog-sync");

  act(() => navigate("sessions"));
  fireEvent.pointerOver(card);
  expect(quote().textContent).toBe("“Why did catalog-sync fail?\nFix it if you can.”");
  expect(within(card).getByText("For example: “Why did catalog-sync fail? Fix it if you can.”")).toBeTruthy();
});

it("keeps the original first ask when it already names no session", async () => {
  await showCard("sessions/s1", { agents: [] });
  expect(quote().textContent).toBe("“Make an agent that reviews\nmy pull requests.”");
  expect(caret()).toBeNull();
});

it("pauses mid-word on entering a session and resumes at the same character on the list", async () => {
  await showCard("sessions");
  await tick(700);
  await tick(60);
  expect(quote().textContent).toBe("“W");
  expect(caret()).toBeTruthy();
  act(() => navigate("sessions/s1"));
  expect(quote().textContent).toBe(sessionAsk);
  expect(caret()).toBeNull();
  await tick(30_000);
  act(() => navigate("sessions"));
  expect(quote().textContent).toBe("“W");
  await tick(60);
  expect(quote().textContent).toBe("“Wh");
  expect(caret()).toBeTruthy();
});

it("does not pause for the same path outside the preview", async () => {
  await showCard("sessions/s1", { preview: false });
  await tick(700);
  await tick(60);
  expect(quote().textContent).toBe("“W");
  expect(caret()).toBeTruthy();
});
