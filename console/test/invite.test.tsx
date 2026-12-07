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
const matchingInvite = { ...validInvite, signedIn: { name: "Pat", email: "PAT@example.com" } };
const mismatchedInvite = { ...validInvite, signedIn: { name: "Pat", email: "pat@other.example" } };

function renderInvite(invite: InviteLookup = validInvite, options: {
  lookupError?: Response;
  refreshedInvite?: InviteLookup;
  acceptError?: Response;
  next?: string;
} = {}) {
  let attempts = 0;
  const providerUrl = "https://login.example.com/authorize";
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === lookupPath && init.method === "GET") {
      if (++attempts === 1 && options.lookupError) return options.lookupError;
      return Response.json(attempts > 1 && options.refreshedInvite ? options.refreshedInvite : invite);
    }
    if (path === "/console/auth/methods" && init.method === "GET") {
      return Response.json({ github: true, google: true, password: true, signup: true });
    }
    if (init.method === "POST") {
      if (path === `${lookupPath}/accept`) return options.acceptError ?? Response.json({ team: { ...team, role: "member" } });
      if (path === "/console/auth/github" || path === "/console/auth/google") return Response.json({ url: providerUrl });
      if (path === "/console/auth/signup" || path === "/console/auth/password") return Response.json({ next: options.next ?? joined });
      if (path === "/console/auth/logout") return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${init.method} ${path}`);
  });
  const assign = vi.fn();
  const reload = vi.fn();
  // jsdom seals Location methods, so replace the test global with a URL and navigation spies.
  vi.stubGlobal("location", Object.assign(new URL(location.href), { assign, reload }));
  vi.stubGlobal("fetch", fetch);
  render(<InvitePage token={token} />);
  return { assign, reload, fetch, providerUrl };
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
    { scenario: "sign-up", label: "Create account and join", path: "/console/auth/signup", next: joined },
    { scenario: "sign-in", label: "Sign in and join", path: "/console/auth/password", next: joined },
    { scenario: "sign-in returning to the invite", label: "Sign in and join", path: "/console/auth/password", next: `/console/invite/${token}` },
  ])("includes the invite token in email $scenario and follows the server's next path", async ({ label, path, next }) => {
    const { assign, fetch } = renderInvite(validInvite, { next });
    await openEmailForm();
    if (path === "/console/auth/password") fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const password = "test-password";
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
    fireEvent.click(screen.getByRole("button", { name: label }));

    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(next));
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ email, password, teamInvite: token }),
    }));
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());
  });

  it("offers to join directly when the signed-in email matches", async () => {
    renderInvite(matchingInvite);
    expect(await screen.findByRole("heading", { name: "Join Northwind", level: 1 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join Northwind" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch account" })).toBeTruthy();
    expect(screen.queryByText(/This invite was sent to/)).toBeNull();
  });

  it("uses the inviter's name for a founder-named team", async () => {
    renderInvite({ ...validInvite, team: { ...team, name: "Maya" } });
    expect(await screen.findByRole("heading", { name: "Join Maya Okafor's team on camelRun", level: 1 })).toBeTruthy();
    expect(screen.getByText("Maya Okafor invited you to join as a member. You'll share the team's AI agents, API keys and credit, at no cost to you.")).toBeTruthy();
  });

  it("warns about a different email and accepts the invite with the current account", async () => {
    const { assign, fetch } = renderInvite(mismatchedInvite);
    const join = await screen.findByRole("button", { name: "Join with this account" });
    const note = screen.getByText(/This invite was sent to/);
    expect(within(note).getByText(email)).toBeTruthy();
    expect(screen.getByText(mismatchedInvite.signedIn.email)).toBeTruthy();

    fireEvent.click(join);
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
    expect(fetch).toHaveBeenCalledWith(`${lookupPath}/accept`, expect.objectContaining({ method: "POST", body: "{}" }));
  });

  it("signs out and reloads when a mismatched invitee chooses the invited email", async () => {
    const { assign, reload, fetch } = renderInvite(mismatchedInvite);
    fireEvent.click(await screen.findByRole("button", { name: `Sign in as ${email}` }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith("/console/auth/logout", expect.objectContaining({ method: "POST" }));
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    { code: "team_full", message: "Northwind has as many people as a team can have. Ask Maya Okafor to make room, then try again." },
    { code: "team_membership_limit", message: "You're on as many teams as one person can be. Leave one from its Team page, then try again." },
  ])("shows the $code message and lets the invitee try again", async ({ code, message }) => {
    const { assign, fetch } = renderInvite(matchingInvite, {
      acceptError: Response.json({ error: { code, message: "No room" } }, { status: 409 }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Join Northwind" }));
    expect(within(await screen.findByRole("alert")).getByText(message)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Join Northwind" }) as HTMLButtonElement).disabled).toBe(false);
    expect(fetch.mock.calls.filter(([path]) => path === lookupPath)).toHaveLength(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it("reloads the lookup when the invite expires during acceptance", async () => {
    const { assign, fetch } = renderInvite(matchingInvite, {
      acceptError: Response.json({ error: { code: "team_invite_expired", message: "Invite expired" } }, { status: 410 }),
      refreshedInvite: { status: "expired", inviter: validInvite.inviter },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Join Northwind" }));
    expect(await screen.findByRole("heading", { name: "This invite has expired" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to camelRun" }).getAttribute("href")).toBe("/console/");
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      [lookupPath, "GET"], [`${lookupPath}/accept`, "POST"], [lookupPath, "GET"],
    ]);
    expect(assign).not.toHaveBeenCalled();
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
    const links = screen.getAllByRole("link");
    expect(links).toEqual([screen.getByRole("link", { name: "Go to camelRun" })]);
    expect(links[0].getAttribute("href")).toBe("/console/");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(lookupPath, expect.objectContaining({ method: "GET" }));
  });

  it("shows an invalid link when the lookup returns HTTP 404", async () => {
    const { fetch } = renderInvite(validInvite, { lookupError: new Response(null, { status: 404 }) });
    expect(await screen.findByRole("heading", { name: "This invite link doesn't work" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to camelRun" }).getAttribute("href")).toBe("/console/");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(lookupPath, expect.objectContaining({ method: "GET" }));
  });

  it("retries a failed lookup", async () => {
    const { fetch } = renderInvite({ status: "expired" }, {
      lookupError: Response.json({ error: { message: "Invite service unavailable" } }, { status: 503 }),
    });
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
