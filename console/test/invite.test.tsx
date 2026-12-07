import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InviteLookup } from "../web/lib/team";
import { InvitePage } from "../web/pages/invite";
import { TEAM_NOW } from "./team-fixtures";

vi.mock("../web/components/auth-layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const token = "invite_123";
const lookupPath = `/console/auth/invites/${token}`;
const team = { id: "tnt_0123456789abcdef", name: "Northwind" };
const joined = "/console/?joined=tnt_0123456789abcdef";
const email = "pat@example.com";
const validInvite: InviteLookup = {
  status: "valid",
  team,
  inviter: { name: "Maya Okafor" },
  email,
  role: "member",
  expiresAt: "2026-12-13T12:00:00Z",
  signedIn: null,
};

function renderInvite(invite: InviteLookup = validInvite, options: { failFirstLookup?: boolean } = {}) {
  let attempts = 0;
  const providerUrl = "https://login.example.com/authorize";
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === lookupPath && init.method === "GET") {
      if (++attempts === 1 && options.failFirstLookup) {
        return Response.json({ error: { message: "Invite service unavailable" } }, { status: 503 });
      }
      return Response.json(invite);
    }
    if (path === "/console/auth/methods" && init.method === "GET") {
      return Response.json({ github: true, google: true, password: true, signup: true });
    }
    if (init.method === "POST") {
      if (path === `${lookupPath}/accept`) return Response.json({ team: { ...team, role: "member" } });
      if (path === "/console/auth/github" || path === "/console/auth/google") return Response.json({ url: providerUrl });
      if (path === "/console/auth/signup" || path === "/console/auth/password") return Response.json({ next: joined });
    }
    throw new Error(`Unexpected request: ${init.method} ${path}`);
  });
  const assign = vi.fn();
  // jsdom seals Location.assign, so replace the test global with a URL and a navigation spy.
  vi.stubGlobal("location", Object.assign(new URL(location.href), { assign }));
  vi.stubGlobal("fetch", fetch);
  render(<InvitePage token={token} />);
  return { assign, fetch, providerUrl };
}

async function openEmailForm() {
  fireEvent.click(await screen.findByRole("button", { name: "Continue with email" }));
}

beforeEach(() => {
  vi.useFakeTimers({ now: TEAM_NOW, toFake: ["Date"] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.title = "";
});

describe("Team invitation", () => {
  it("offers GitHub, Google and email to a signed-out invitee", async () => {
    renderInvite();
    expect(await screen.findByRole("heading", { name: "Join Northwind on camelRun", level: 1 })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Continue with GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create account and join" })).toBeNull();

    await openEmailForm();
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe(email);
    expect(screen.getByRole("button", { name: "Create account and join" })).toBeTruthy();
  });

  it.each([
    ["GitHub", "github"],
    ["Google", "google"],
  ])("starts %s sign-in with the invite token", async (label, provider) => {
    const { assign, fetch, providerUrl } = renderInvite();
    fireEvent.click(await screen.findByRole("button", { name: `Continue with ${label}` }));

    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(providerUrl));
    expect(fetch).toHaveBeenCalledWith(`/console/auth/${provider}`, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ teamInvite: token }),
    }));
  });

  it.each([
    ["sign-up", "Create account and join", "/console/auth/signup"],
    ["sign-in", "Sign in and join", "/console/auth/password"],
  ])("includes the invite token in email %s", async (mode, label, path) => {
    const { assign, fetch } = renderInvite();
    await openEmailForm();
    if (mode === "sign-in") fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const password = "test-password";
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
    fireEvent.click(screen.getByRole("button", { name: label }));

    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ email, password, teamInvite: token }),
    }));
  });

  it("offers to join directly when the signed-in email matches", async () => {
    renderInvite({ ...validInvite, signedIn: { name: "Pat", email: "PAT@example.com" } });
    expect(await screen.findByRole("heading", { name: "Join Northwind", level: 1 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join Northwind" })).toBeTruthy();
    expect(screen.queryByText(/This invite was sent to/)).toBeNull();
  });

  it("warns about a different email and accepts the invite with the current account", async () => {
    const { assign, fetch } = renderInvite({ ...validInvite, signedIn: { name: "Pat", email: "pat@other.example" } });
    const join = await screen.findByRole("button", { name: "Join with this account" });
    const note = screen.getByText(/This invite was sent to/);
    expect(within(note).getByText(email)).toBeTruthy();
    expect(note.textContent).toContain("You can still join with this account.");
    expect(screen.getByText("pat@other.example")).toBeTruthy();

    fireEvent.click(join);
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
    expect(fetch).toHaveBeenCalledWith(`${lookupPath}/accept`, expect.objectContaining({ method: "POST", body: "{}" }));
  });

  it("opens the team without a joined notice for an existing member", async () => {
    const { assign, fetch } = renderInvite({
      ...validInvite,
      signedIn: { name: "Pat", email },
      alreadyMember: true,
    });
    expect(await screen.findByRole("heading", { name: "You're already on Northwind" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Northwind" }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith("/console/"));
    expect(fetch).toHaveBeenCalledWith(`${lookupPath}/accept`, expect.objectContaining({ method: "POST" }));
  });

  it.each([
    ["expired", "This invite has expired"],
    ["revoked", "This invite link no longer works"],
    ["accepted", "This invite was already used"],
    ["not_found", "This invite link doesn't work"],
  ] as const)("shows the %s invite state", async (status, heading) => {
    const { fetch } = renderInvite({ status });
    expect(await screen.findByRole("heading", { name: heading, level: 1 })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in to camelRun" }).getAttribute("href")).toBe("/console/");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(lookupPath, expect.objectContaining({ method: "GET" }));
  });

  it("retries a failed lookup", async () => {
    const { fetch } = renderInvite({ status: "expired" }, { failFirstLookup: true });
    expect(await screen.findByRole("heading", { name: "This invite didn't load" })).toBeTruthy();
    expect(screen.getByText("Invite service unavailable")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "This invite has expired" })).toBeTruthy();
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      [lookupPath, "GET"],
      [lookupPath, "GET"],
    ]);
  });
});
