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
const switchLabel = `Switch to ${email}`;
const joinAsLabel = `Join as ${mismatchedInvite.signedIn.email}`;
const switchNote = `Either account can join. Switching signs you out, so you can sign in or create an account as ${email}.`;

function renderInvite(invite: InviteLookup = validInvite, options: {
  lookupError?: Response;
  refreshedInvite?: InviteLookup;
  firstAcceptError?: Response;
  retryAcceptResponse?: Promise<Response>;
  next?: string;
} = {}) {
  let attempts = 0;
  let accepts = 0;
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
      if (path === `${lookupPath}/accept`) {
        if (++accepts === 1 && options.firstAcceptError) return options.firstAcceptError;
        if (accepts === 2 && options.retryAcceptResponse) return options.retryAcceptResponse;
        return Response.json({ team: { ...team, role: "member" } });
      }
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
  fireEvent.click(await screen.findByRole("button", { name: "Join with email" }));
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
    expect(await screen.findByRole("button", { name: "Join with GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join with Google" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create account and join" })).toBeNull();

    await openEmailForm();
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe(email);
    expect(screen.getByRole("button", { name: "Create account and join" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join with GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join with Google" })).toBeTruthy();
  });

  it.each([
    ["GitHub", "github"],
    ["Google", "google"],
  ])("starts %s sign-in with the invite token", async (label, provider) => {
    const { assign, fetch, providerUrl } = renderInvite();
    fireEvent.click(await screen.findByRole("button", { name: `Join with ${label}` }));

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
    const { assign, fetch } = renderInvite(matchingInvite);
    expect(await screen.findByRole("heading", { name: "Join Northwind", level: 1 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch account" })).toBeTruthy();
    expect(screen.getByText("Your own agents and credit stay as they are.")).toBeTruthy();
    expect(screen.queryByText(/This invite was sent to/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Join Northwind" }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
    expect(fetch).toHaveBeenCalledWith(`${lookupPath}/accept`, expect.objectContaining({ method: "POST" }));
  });

  it("uses the inviter's name for a founder-named team", async () => {
    renderInvite({ ...validInvite, team: { ...team, name: "Maya" } });
    expect(await screen.findByRole("heading", { name: "Join Maya Okafor's team on camelRun", level: 1 })).toBeTruthy();
    expect(screen.getByText("Maya Okafor invited you to join as a member. You'll use the team's AI agents and API keys, and its credit pays for what you run. Joining is free.")).toBeTruthy();
  });

  it("warns about a different email and accepts the invite with the current account", async () => {
    const { assign, fetch } = renderInvite(mismatchedInvite);
    const join = await screen.findByRole("button", { name: joinAsLabel });
    const switchButton = screen.getByRole("button", { name: switchLabel });
    expect(screen.getAllByRole("button")).toEqual([switchButton, join]);
    expect(switchButton.getAttribute("data-variant")).toBe("default");
    expect(join.getAttribute("data-variant")).toBe("outline");
    const note = screen.getByText(/This invite was sent to/);
    expect(within(note).getByText(email)).toBeTruthy();
    expect(screen.getByText(mismatchedInvite.signedIn.email)).toBeTruthy();

    fireEvent.click(join);
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
    expect(fetch).toHaveBeenCalledWith(`${lookupPath}/accept`, expect.objectContaining({ method: "POST", body: "{}" }));
  });

  it("signs out and reloads when a mismatched invitee chooses the invited email", async () => {
    const { assign, reload, fetch } = renderInvite(mismatchedInvite);
    const switchButton = await screen.findByRole("button", { name: switchLabel });
    expect(screen.getByText(switchNote)).toBeTruthy();
    fireEvent.click(switchButton);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith("/console/auth/logout", expect.objectContaining({ method: "POST" }));
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    { code: "team_full", title: "Northwind is full", message: "It has as many people as a team can have. Ask Maya Okafor to make room, then try again.", mismatch: false },
    { code: "team_membership_limit", title: "You're on too many teams", message: "You're on as many teams as one person can be. Leave one from its Team page, then try again.", mismatch: true },
    { code: "service_unavailable", title: "You didn't join yet", message: "Invite service unavailable", mismatch: true },
  ])("shows the $code alert and lets the invitee try again", async ({ code, title, message, mismatch }) => {
    const { assign, fetch } = renderInvite(mismatch ? mismatchedInvite : matchingInvite, {
      firstAcceptError: Response.json({ error: { code, message: "Invite service unavailable" } }, { status: code === "service_unavailable" ? 503 : 409 }),
    });
    const joinLabel = mismatch ? joinAsLabel : "Join Northwind";
    fireEvent.click(await screen.findByRole("button", { name: joinLabel }));
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText(title)).toBeTruthy();
    expect(alert.getByText(message)).toBeTruthy();
    expect(screen.queryByRole("button", { name: joinLabel })).toBeNull();
    expect(screen.queryByRole("button", { name: switchLabel })).toBeNull();
    expect(screen.queryByText(switchNote)).toBeNull();
    expect(screen.queryByText("Your own agents and credit stay as they are.")).toBeNull();
    const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Try again" });
    expect(retry.getAttribute("data-variant")).toBe("outline");
    expect(retry.disabled).toBe(false);
    expect(assign).not.toHaveBeenCalled();

    fireEvent.click(retry);
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      [lookupPath, "GET"], [`${lookupPath}/accept`, "POST"], [`${lookupPath}/accept`, "POST"],
    ]);
  });

  it("keeps Try again visible and the original actions and fine print hidden while retrying a join", async () => {
    const retryResponse = Promise.withResolvers<Response>();
    const { assign, fetch } = renderInvite(mismatchedInvite, {
      firstAcceptError: Response.json({ error: { code: "service_unavailable", message: "Invite service unavailable" } }, { status: 503 }),
      retryAcceptResponse: retryResponse.promise,
    });
    fireEvent.click(await screen.findByRole("button", { name: joinAsLabel }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(fetch.mock.calls.filter(([path, init]) => path === `${lookupPath}/accept` && init.method === "POST")).toHaveLength(2);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Try again" }).disabled).toBe(true);
    expect(within(screen.getByRole("alert")).getByText("Invite service unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: joinAsLabel })).toBeNull();
    expect(screen.queryByRole("button", { name: switchLabel })).toBeNull();
    expect(screen.queryByText(switchNote)).toBeNull();
    expect(assign).not.toHaveBeenCalled();

    retryResponse.resolve(Response.json({ team: { ...team, role: "member" } }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
  });

  it("reloads the lookup when the invite expires during acceptance", async () => {
    const { assign, fetch } = renderInvite(matchingInvite, {
      firstAcceptError: Response.json({ error: { code: "team_invite_expired", message: "Invite expired" } }, { status: 410 }),
      refreshedInvite: { status: "expired", inviter: validInvite.inviter, signedIn: matchingInvite.signedIn },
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

  describe.each([
    { visitor: "signed out", signedIn: null },
    { visitor: "signed in", signedIn: matchingInvite.signedIn },
  ])("when $visitor", ({ signedIn }) => {
    it.each([
      ["expired", "This invite has expired"],
      ["revoked", "This invite link no longer works"],
      ["accepted", "This invite was already used"],
      ["not_found", "This invite link doesn't work"],
    ] as const)("offers one way back to camelRun when the invite is %s", async (status, heading) => {
      const { fetch } = renderInvite({ status, signedIn });
      expect(await screen.findByRole("heading", { name: heading, level: 1 })).toBeTruthy();
      const go = screen.getByRole("link", { name: "Go to camelRun" });
      expect(screen.getAllByRole("link")).toEqual([go]);
      expect(go.getAttribute("href")).toBe("/console/");
      expect(fetch).toHaveBeenCalledExactlyOnceWith(lookupPath, expect.objectContaining({ method: "GET" }));
    });
  });

  it("tells the invitee to ask the inviter for a new link when theirs was revoked", async () => {
    renderInvite({ status: "revoked", inviter: validInvite.inviter });
    expect(await screen.findByText("A newer invite replaced it, or Maya Okafor took it back. Look for a newer email, or ask them for a new one.")).toBeTruthy();
  });

  it("shows an invalid link when the lookup returns HTTP 404", async () => {
    const { fetch } = renderInvite(validInvite, { lookupError: new Response(null, { status: 404 }) });
    expect(await screen.findByRole("heading", { name: "This invite link doesn't work" })).toBeTruthy();
    expect(screen.getByText("It may be missing a part, or it isn't for this site. Open it again from the invite email, or ask the person who invited you for a new one.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to camelRun" }).getAttribute("href")).toBe("/console/");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(lookupPath, expect.objectContaining({ method: "GET" }));
  });

  it("names the inviter when telling someone how to replace a link that doesn't work", async () => {
    renderInvite({ status: "not_found", inviter: validInvite.inviter });
    expect(await screen.findByText("It may be missing a part, or it isn't for this site. Open it again from the invite email, or ask Maya Okafor for a new one.")).toBeTruthy();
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
