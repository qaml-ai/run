import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
const invitePath = `/console/invite/${token}`;
const resendPath = "/console/auth/email/verify/resend";
const sentKey = `cr.invite.sent.${token}`;
const team = { id: "tnt_0123456789abcdef", name: "Northwind" };
const joined = "/console/?joined=tnt_0123456789abcdef";
const email = "pat@example.com";
const password = "test-password";
const validInvite: InviteLookup = {
  status: "valid",
  team,
  inviter: { name: "Maya Okafor" },
  email,
  role: "member",
  expiresAt: "2026-12-13T12:00:00Z",
  signedIn: null,
};
const matchingInvite = { ...validInvite, signedIn: { name: "Pat", email, matches: true, verified: true } };
const mismatchedInvite = { ...validInvite, signedIn: { name: "Pat", email: "pat@other.example", matches: false, verified: true } };
const unverifiedInvite = { ...validInvite, signedIn: { ...matchingInvite.signedIn, verified: false } };
const limits = [
  { code: "team_full", title: "Northwind is full", message: "It has as many people as a team can have. Ask Maya Okafor to make room, then try again." },
  { code: "team_membership_limit", title: "You're on too many teams", message: "You're on as many teams as one person can be. Leave one from its Team page, then try again." },
];

function renderInvite(invite: InviteLookup = validInvite, options: {
  lookupError?: Response;
  firstAcceptError?: Response;
  retryAcceptResponse?: Promise<Response>;
  authResponse?: Response;
  resendResponse?: Response;
  search?: string;
  teams?: { id: string; name: string; role: "admin" | "member"; memberCount: number; active: boolean }[];
} = {}) {
  let current = invite;
  let lookups = 0;
  let accepts = 0;
  const providerUrl = "https://login.example.com/authorize";
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === lookupPath && init.method === "GET") {
      if (++lookups === 1 && options.lookupError) return options.lookupError;
      return Response.json(current);
    }
    if (path === "/console/auth/methods" && init.method === "GET") {
      return Response.json({ github: true, google: true, password: true, signup: true });
    }
    if (path === "/console/auth/teams" && init.method === "GET") return Response.json({ teams: options.teams ?? [] });
    if (init.method === "POST") {
      if (path === `${lookupPath}/accept`) {
        if (++accepts === 1 && options.firstAcceptError) return options.firstAcceptError;
        if (accepts === 2 && options.retryAcceptResponse) return options.retryAcceptResponse;
        return Response.json({ team: { ...team, role: "member" } });
      }
      if (path === "/console/auth/github" || path === "/console/auth/google") return Response.json({ url: providerUrl });
      if (path === "/console/auth/signup" || path === "/console/auth/password") return options.authResponse ?? Response.json({ next: joined });
      if (path === resendPath) return options.resendResponse ?? new Response(null, { status: 204 });
      if (path === "/console/auth/logout") return new Response(null, { status: 204 });
      if (path === "/console/auth/teams/switch") return Response.json({ team: { ...team, role: "member" } });
    }
    throw new Error(`Unexpected request: ${init.method} ${path}`);
  });
  const assign = vi.fn();
  const reload = vi.fn();
  if (options.search) history.replaceState(null, "", invitePath + options.search);
  // jsdom seals Location methods. Read the real URL on each mount and intercept navigation.
  vi.stubGlobal("location", Object.assign(new URL(document.URL), { assign, reload }));
  vi.stubGlobal("fetch", fetch);
  const { unmount } = render(<InvitePage token={token} />);
  return { assign, reload, fetch, providerUrl, unmount, setLookup: (next: InviteLookup) => { current = next; } };
}

async function openEmailForm() {
  fireEvent.click(await screen.findByRole("button", { name: "Join with email" }));
}

async function submitEmailForm(label: string) {
  await openEmailForm();
  if (label === "Sign in and join") fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: label }));
}

// Signed out, this browser signed up (or gave the password) and the link joins here; signed in, the invitee joins afterwards.
function expectConfirmationText(start: "We'll email" | "We sent", signedIn = false, here = true) {
  const open = signedIn
    ? "Open it to confirm your address, then come back to this invite to join Northwind."
    : here
      ? "Open it in this browser to join Northwind right away; anywhere else, it asks for your password first."
      : "Open it to confirm your address and join Northwind; it asks for your password, or lets you set one.";
  expect(screen.getByText(/^(We'll email|We sent) a link to/).textContent).toBe(`${start} a link to ${email}. ${open}`);
}

function expectFirstSendButton(signedIn = false, here = true) {
  expectConfirmationText("We'll email", signedIn, here);
  expect(screen.getByRole("status").textContent).toBe("");
  const send = screen.getByRole("button", { name: "Email me a link" });
  expect(send.classList.contains("px-6")).toBe(true); // Hero size.
  return send;
}

beforeEach(() => {
  history.replaceState(null, "", invitePath);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  document.title = "";
});

describe("Team invitation", () => {
  it("offers GitHub, Google and email to a signed-out invitee", async () => {
    vi.useFakeTimers({ now: TEAM_NOW, toFake: ["Date"] });
    renderInvite();
    expect(await screen.findByRole("heading", { name: "Join Northwind on camelRun", level: 1 })).toBeTruthy();
    expect(screen.getByText("Only this address can join")).toBeTruthy();
    expect(screen.getByText(email)).toBeTruthy();
    expect(screen.getByText("Use a Google or GitHub account with this address, or join with email.")).toBeTruthy();
    expect(screen.getByText("Expires in 6 days")).toBeTruthy();
    expect(screen.queryByText(/Sent to/i)).toBeNull();
    expect(await screen.findByRole("button", { name: "Join with GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join with Google" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create account" })).toBeNull();

    await openEmailForm();
    expect(screen.getByLabelText("Email")).toMatchObject({ value: email, readOnly: true });
    expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
    expect(screen.getByText(`Next, open the link we email to ${email} to confirm it's yours. That joins you to Northwind.`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join with GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join with Google" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("button", { name: "Sign in and join" })).toBeTruthy();
    expect(screen.getByLabelText("Email")).toMatchObject({ value: email, readOnly: true });
  });

  it("links the email sign-in form to a password reset that comes back to the invite", async () => {
    renderInvite();
    await openEmailForm();
    expect(screen.queryByRole("link", { name: "Forgot password?" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("link", { name: "Forgot password?" }).getAttribute("href"))
      .toBe("/console/forgot-password?next=%2Fconsole%2Finvite%2Finvite_123");
  });

  it("only offers email sign-in when the server can't send email", async () => {
    renderInvite({ ...validInvite, emailSignup: false });
    await openEmailForm();
    expect(screen.getByRole("button", { name: "Sign in and join" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create account" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create an account" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Forgot password?" })).toBeNull();
    expect(screen.getByText("New to camelRun? Join with GitHub or Google.")).toBeTruthy();
  });

  it.each([
    ["GitHub", "github"],
    ["Google", "google"],
  ])("starts %s sign-in with the invite token", async (label, provider) => {
    const { assign, fetch, providerUrl } = renderInvite();
    fireEvent.click(await screen.findByRole("button", { name: `Join with ${label}` }));

    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(providerUrl));
    expect(sessionStorage.getItem("cr.invite.provider")).toBe(provider);
    expect(fetch).toHaveBeenCalledWith(`/console/auth/${provider}`, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ teamInvite: token }),
    }));
  });

  it.each([
    { provider: "google", title: `That Google account isn't ${email}`, message: "This invite is only for that address. Try again and pick the Google account for it, or join with email if it isn't on Google." },
    { provider: "github", title: `That GitHub account doesn't have ${email}`, message: "This invite is only for that address. Add it to that GitHub account as a verified email and try again, or join with email." },
    { provider: null, title: `That account doesn't use ${email}`, message: "This invite is only for that address. Use a Google or GitHub account with it, or join with email." },
  ])("explains a wrong account after OAuth with provider $provider and consumes the error", async ({ provider, title, message }) => {
    if (provider) sessionStorage.setItem("cr.invite.provider", provider);
    const historyLength = history.length;
    const { unmount } = renderInvite(validInvite, { search: "?error=team_invite_wrong_account&from=mail#join" });
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText(title)).toBeTruthy();
    expect(alert.getByText(message)).toBeTruthy();
    expect(screen.queryByText("Only this address can join")).toBeNull();
    expect((await screen.findByRole("button", { name: "Join with email" })).getAttribute("data-variant")).toBe("outline");
    const googleLabel = provider === "google" ? "Try Google again" : "Join with Google";
    for (const name of ["Join with GitHub", googleLabel]) {
      expect(screen.getByRole("button", { name }).classList.contains("bg-foreground")).toBe(true);
    }
    expect(document.URL).toBe(new URL(invitePath + "?from=mail#join", document.baseURI).href);
    expect(history.length).toBe(historyLength);
    expect(sessionStorage.getItem("cr.invite.provider")).toBeNull();

    unmount();
    renderInvite();
    await screen.findByRole("button", { name: "Join with email" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ...limits,
    { code: "access_denied", title: "Sign-in didn't finish", message: "Sign-in was cancelled. Try again, or sign in with email." },
  ])("explains $code after OAuth when signed out", async ({ code, title, message }) => {
    renderInvite(validInvite, { search: `?error=${code}` });
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText(title)).toBeTruthy();
    expect(alert.getByText(message)).toBeTruthy();
    expect(new URL(document.URL).search).toBe("");
  });

  it("keeps the invite usable during an OAuth rollout without showing a red alert", async () => {
    renderInvite(validInvite, { search: "?error=do_update_pending" });
    await screen.findByRole("button", { name: "Join with Google" });
    expect(screen.getByRole("status").textContent).toContain("Updating, back in a minute");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(limits)("offers to retry $code when OAuth returns signed in", async ({ code, title, message }) => {
    const { assign } = renderInvite(matchingInvite, { search: `?error=${code}` });
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText(title)).toBeTruthy();
    expect(alert.getByText(message)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
  });

  it("offers to email the confirmation link after OAuth returns an unverified address", async () => {
    renderInvite(validInvite, { search: "?error=team_invite_email_unverified" });
    expect(await screen.findByRole("heading", { name: "Confirm your email to join Northwind" })).toBeTruthy();
    // This browser didn't sign up or give the password, so the link asks for it here too.
    expectFirstSendButton(false, false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(new URL(document.URL).search).toBe("");
  });

  it.each([
    { scenario: "sign-up", label: "Create account", path: "/console/auth/signup", next: joined },
    { scenario: "sign-in", label: "Sign in and join", path: "/console/auth/password", next: joined },
    { scenario: "sign-in returning to the invite", label: "Sign in and join", path: "/console/auth/password", next: `/console/invite/${token}` },
  ])("includes the invite token in email $scenario and follows the server's next path", async ({ label, path, next }) => {
    const { assign, fetch } = renderInvite(validInvite, { authResponse: Response.json({ next }) });
    await submitEmailForm(label);

    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(next));
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ email, password, teamInvite: token }),
    }));
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());
  });

  it("remembers the confirmation email after sign-up until the invitee goes back to the invite", async () => {
    const { assign, fetch, unmount } = renderInvite(validInvite, {
      authResponse: Response.json({ next: joined, pendingVerification: true }, { status: 201 }),
    });
    await submitEmailForm("Create account");
    expect(await screen.findByRole("heading", { name: "Confirm your email to join Northwind" })).toBeTruthy();
    expectConfirmationText("We sent");
    expect(screen.getByRole("button", { name: "Send a new link" }).getAttribute("data-variant")).toBe("outline");
    expect(screen.getByRole("status").textContent).toBe("Not there? Check your spam folder.");
    expect(sessionStorage.getItem(sentKey)).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());

    unmount();
    renderInvite();
    expect(await screen.findByRole("heading", { name: "Confirm your email to join Northwind" })).toBeTruthy();
    expectConfirmationText("We sent");
    expect(screen.getByRole("button", { name: "Send a new link" }).getAttribute("data-variant")).toBe("outline");
    fireEvent.click(screen.getByRole("button", { name: "Back to the invite" }));
    expect(await screen.findByRole("button", { name: "Join with email" })).toBeTruthy();
    expect(sessionStorage.getItem(sentKey)).toBeNull();
  });

  it("asks an unverified password account to confirm after sign-in is refused", async () => {
    const { assign, fetch } = renderInvite(validInvite, {
      authResponse: Response.json({ error: { code: "team_invite_email_unverified" } }, { status: 403 }),
    });
    await submitEmailForm("Sign in and join");
    expect(await screen.findByRole("heading", { name: "Confirm your email to join Northwind" })).toBeTruthy();
    expectFirstSendButton();
    expect(screen.getByRole("button", { name: "Back to the invite" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sessionStorage.getItem(sentKey)).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());
  });

  it("opens the other invite an unconfirmed account was made through", async () => {
    const other = "/console/invite/invite_456?error=team_invite_email_unverified";
    const { assign } = renderInvite(validInvite, {
      authResponse: Response.json({ error: { code: "team_invite_email_unverified" }, next: other }, { status: 403 }),
    });
    await submitEmailForm("Sign in and join");
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(other));
    expect(screen.queryByRole("heading", { name: "Confirm your email to join Northwind" })).toBeNull();
  });

  it("rechecks the invite when sign-up finds it has ended", async () => {
    const { fetch, setLookup } = renderInvite(validInvite, {
      authResponse: Response.json({
        error: { code: "team_invite_expired", message: "Invite has expired" },
        next: `${invitePath}?error=team_invite_expired`,
      }, { status: 410 }),
    });
    setLookup({ status: "expired", inviter: validInvite.inviter, signedIn: null });
    await submitEmailForm("Create account");
    expect(await screen.findByRole("heading", { name: "This invite has expired" })).toBeTruthy();
    expect(fetch.mock.calls.filter(([path]) => path === lookupPath)).toHaveLength(2);
    expect(screen.queryByText("Invite has expired")).toBeNull();
  });

  it("follows an app connection that was waiting on sign-in", async () => {
    const next = "/oauth/authorize?client_id=abc&state=xyz";
    const { assign, fetch } = renderInvite(validInvite, { authResponse: Response.json({ ok: true, next }) });
    await submitEmailForm("Sign in and join");
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(next));
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());
  });

  it("lets a signed-in owner with an unverified address request a link or switch accounts", async () => {
    renderInvite(unverifiedInvite);
    expect(await screen.findByRole("heading", { name: "Confirm your email to join Northwind" })).toBeTruthy();
    const send = expectFirstSendButton(true);
    expect(screen.getByText("Signed in as")).toBeTruthy();
    expect(screen.getByTitle(email).textContent).toBe(email);
    expect(screen.getAllByRole("button")).toEqual([send, screen.getByRole("button", { name: "Switch account" })]);
    expect(screen.queryByRole("button", { name: "Back to the invite" })).toBeNull();
  });

  it.each([
    { sent: false, button: "Email me a link" },
    { sent: true, button: "Send a new link" },
  ])("sends the invite token and pauses resends after clicking $button", async ({ sent, button }) => {
    vi.useFakeTimers({ now: TEAM_NOW, toFake: ["Date", "setInterval", "clearInterval"] });
    if (sent) sessionStorage.setItem(sentKey, "1");
    const { fetch } = renderInvite(unverifiedInvite);
    const send = await screen.findByRole("button", { name: button });
    expectConfirmationText(sent ? "We sent" : "We'll email", true);
    await act(async () => { fireEvent.click(send); });

    expect(fetch).toHaveBeenCalledWith(resendPath, expect.objectContaining({
      method: "POST", body: JSON.stringify({ teamInvite: token }),
    }));
    expect(screen.getByRole("status").textContent).toBe("Sent. Open the newest email from us, and check spam if it isn't there.");
    expectConfirmationText("We sent", true);
    expect(sessionStorage.getItem(sentKey)).toBeTruthy();
    const countdown = screen.getByRole<HTMLButtonElement>("button", { name: "Send a new link in 1:00" });
    expect(countdown.disabled).toBe(true);
    expect(countdown.getAttribute("data-variant")).toBe("outline");
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send a new link in 0:59" }).disabled).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send a new link" }).disabled).toBe(false);
  });

  it.each([
    { seconds: 240, clock: "4:00" },
    { seconds: 60, clock: "1:00" },
    { seconds: 25, clock: "0:25" },
    { seconds: undefined, clock: "1:00" },
  ])("disables resending for $clock after a 429 with Retry-After $seconds", async ({ seconds, clock }) => {
    vi.useFakeTimers({ now: TEAM_NOW, toFake: ["Date", "setInterval", "clearInterval"] });
    renderInvite(unverifiedInvite, {
      resendResponse: new Response(null, { status: 429, headers: seconds === undefined ? {} : { "Retry-After": String(seconds) } }),
    });
    const send = await screen.findByRole("button", { name: "Email me a link" });
    await act(async () => { fireEvent.click(send); });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: `Send a new link in ${clock}` }).disabled).toBe(true);
    expectConfirmationText("We sent", true);
    expect(screen.getByRole("status").textContent).toBe("We sent one a moment ago. Open the newest email from us, and check spam if it isn't there.");
    expect(sessionStorage.getItem(sentKey)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(((seconds ?? 60) - 1) * 1000));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send a new link in 0:01" }).disabled).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send a new link" }).disabled).toBe(false);
  });

  it("keeps the email action available when sending fails", async () => {
    renderInvite(unverifiedInvite, { resendResponse: new Response(null, { status: 503 }) });
    fireEvent.click(await screen.findByRole("button", { name: "Email me a link" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("The email couldn't be sent just now. Try again in a few minutes."));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Email me a link" }).disabled).toBe(false);
  });

  it("rechecks the lookup when a resend finds that the email is already verified", async () => {
    const { fetch, setLookup } = renderInvite(unverifiedInvite, {
      resendResponse: Response.json({ error: { code: "email_already_verified" } }, { status: 409 }),
    });
    const send = await screen.findByRole("button", { name: "Email me a link" });
    fetch.mockClear();
    setLookup(matchingInvite);
    fireEvent.click(send);
    expect(await screen.findByRole("button", { name: "Join Northwind" })).toBeTruthy();
    expect(fetch.mock.calls.slice(0, 2).map(([path, init]) => [path, init.method])).toEqual([
      [resendPath, "POST"], [lookupPath, "GET"],
    ]);
  });

  it("polls after twenty seconds and shows the joined team when the confirmation link was used", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    sessionStorage.setItem(sentKey, "1");
    const { assign, fetch, setLookup } = renderInvite();
    // Entering confirmation also refreshes the lookup. Let that read settle before the link is used.
    await act(async () => {});
    expect(screen.getByRole("heading", { name: "Confirm your email to join Northwind" })).toBeTruthy();
    fetch.mockClear();
    setLookup({ status: "accepted" });
    await act(() => vi.advanceTimersByTimeAsync(19_999));
    expect(fetch).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledWith(lookupPath, expect.objectContaining({ method: "GET" }));
    expect(screen.getByRole("heading", { name: "You joined Northwind" })).toBeTruthy();
    expect(screen.getByText("Your email is confirmed.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Northwind" }));
    expect(assign).toHaveBeenCalledExactlyOnceWith("/console/");
  });

  it("offers to join directly when the signed-in email matches", async () => {
    const { assign, fetch } = renderInvite(matchingInvite);
    expect(await screen.findByRole("heading", { name: "Join Northwind", level: 1 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch account" })).toBeTruthy();
    expect(screen.getByText("Your own agents and credit stay as they are.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Join Northwind" }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
    expect(fetch).toHaveBeenCalledWith(`${lookupPath}/accept`, expect.objectContaining({ method: "POST" }));
  });

  it("switches a matching account by signing out and opening the invite path", async () => {
    const { assign, reload, fetch } = renderInvite(matchingInvite, { search: "?from=email" });
    fireEvent.click(await screen.findByRole("button", { name: "Switch account" }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(invitePath));
    expect(fetch).toHaveBeenCalledWith("/console/auth/logout", expect.objectContaining({ method: "POST" }));
    expect(reload).not.toHaveBeenCalled();
  });

  it("uses the inviter's name for a founder-named team", async () => {
    renderInvite({ ...validInvite, team: { ...team, name: "Maya" } });
    expect(await screen.findByRole("heading", { name: "Join Maya Okafor's team on camelRun", level: 1 })).toBeTruthy();
    expect(screen.getByText("Maya Okafor invited you to join as a member. You'll use the team's AI agents and API keys, and its credit pays for what you run. Joining is free.")).toBeTruthy();
  });

  it("only lets a mismatched account sign out and reopen the invite with the invited address", async () => {
    const { assign, reload, fetch } = renderInvite(mismatchedInvite, { search: "?from=email#join" });
    expect(await screen.findByRole("heading", { name: "Join Northwind" })).toBeTruthy();
    expect(screen.getByText("Signed in as")).toBeTruthy();
    expect(screen.getByText(mismatchedInvite.signedIn.email)).toBeTruthy();
    expect(screen.getByText(/This invite is only for/).textContent).toBe(`This invite is only for ${email}.`);
    expect(screen.getByText(`Signing out doesn't affect ${mismatchedInvite.signedIn.email}. Want that one on the team? Ask Maya Okafor to invite it.`)).toBeTruthy();
    expect(screen.getByRole("link", { name: `Keep using ${mismatchedInvite.signedIn.email}` }).getAttribute("href")).toBe("/console/");
    const switchButton = screen.getByRole("button", { name: `Sign out and use ${email}` });
    expect(screen.getAllByRole("button")).toEqual([switchButton]);
    fireEvent.click(switchButton);
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(invitePath));
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      [lookupPath, "GET"], ["/console/auth/logout", "POST"],
    ]);
    expect(reload).not.toHaveBeenCalled();
  });

  it.each([
    ...limits,
    { code: "service_unavailable", title: "You didn't join yet", message: "Invite service unavailable" },
  ])("shows the $code alert and lets the invitee try again", async ({ code, title, message }) => {
    const { assign, fetch } = renderInvite(matchingInvite, {
      firstAcceptError: Response.json({ error: { code, message: "Invite service unavailable" } }, { status: code === "service_unavailable" ? 503 : 409 }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Join Northwind" }));
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText(title)).toBeTruthy();
    expect(alert.getByText(message)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join Northwind" })).toBeNull();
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

  it("keeps the error visible and disables Try again while retrying a join", async () => {
    const retryResponse = Promise.withResolvers<Response>();
    const { assign, fetch } = renderInvite(matchingInvite, {
      firstAcceptError: Response.json({ error: { code: "service_unavailable", message: "Invite service unavailable" } }, { status: 503 }),
      retryAcceptResponse: retryResponse.promise,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Join Northwind" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(fetch.mock.calls.filter(([path, init]) => path === `${lookupPath}/accept` && init.method === "POST")).toHaveLength(2);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Try again" }).disabled).toBe(true);
    expect(within(screen.getByRole("alert")).getByText("Invite service unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join Northwind" })).toBeNull();
    expect(screen.queryByText("Your own agents and credit stay as they are.")).toBeNull();
    expect(assign).not.toHaveBeenCalled();

    retryResponse.resolve(Response.json({ team: { ...team, role: "member" } }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(joined));
  });

  it("reloads the lookup when the invite expires during acceptance", async () => {
    const { assign, fetch, setLookup } = renderInvite(matchingInvite, {
      firstAcceptError: Response.json({ error: { code: "team_invite_expired", message: "Invite expired" } }, { status: 410 }),
    });
    setLookup({ status: "expired", inviter: validInvite.inviter, signedIn: matchingInvite.signedIn });
    fireEvent.click(await screen.findByRole("button", { name: "Join Northwind" }));
    expect(await screen.findByRole("heading", { name: "This invite has expired" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to camelRun" }).getAttribute("href")).toBe("/console/");
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      [lookupPath, "GET"], [`${lookupPath}/accept`, "POST"], [lookupPath, "GET"],
    ]);
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    { code: "team_invite_wrong_account", refreshed: mismatchedInvite, button: `Sign out and use ${email}` },
    { code: "team_invite_email_unverified", refreshed: unverifiedInvite, button: "Email me a link" },
  ])("reloads the lookup when accepting is refused with $code", async ({ code, refreshed, button }) => {
    const { assign, fetch, setLookup } = renderInvite(matchingInvite, {
      firstAcceptError: Response.json({ error: { code } }, { status: 403 }),
    });
    const join = await screen.findByRole("button", { name: "Join Northwind" });
    setLookup(refreshed);
    fireEvent.click(join);
    expect(await screen.findByRole("button", { name: button })).toBeTruthy();
    expect(fetch.mock.calls.slice(0, 3).map(([path, init]) => [path, init.method])).toEqual([
      [lookupPath, "GET"], [`${lookupPath}/accept`, "POST"], [lookupPath, "GET"],
    ]);
    expect(screen.queryByRole("button", { name: "Join Northwind" })).toBeNull();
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

  it("switches to the team without using an invite meant for another address", async () => {
    const { assign, fetch } = renderInvite({ ...mismatchedInvite, alreadyMember: true }, {
      teams: [
        { id: "tnt_own", name: "Pat", role: "admin", memberCount: 1, active: true },
        { ...team, role: "member", memberCount: 6, active: false },
      ],
    });
    expect(await screen.findByRole("heading", { name: "You're already on Northwind" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Northwind" }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith("/console/"));
    expect(fetch).toHaveBeenCalledWith("/console/auth/teams/switch", expect.objectContaining({
      method: "POST", body: JSON.stringify({ teamId: team.id }),
    }));
    expect(fetch).not.toHaveBeenCalledWith(`${lookupPath}/accept`, expect.anything());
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

  it("explains when a 404 means teams are disabled", async () => {
    renderInvite(validInvite, {
      lookupError: Response.json({ error: { code: "teams_disabled" } }, { status: 404 }),
    });
    expect(await screen.findByRole("heading", { name: "Teams aren't available here yet" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to camelRun" }).getAttribute("href")).toBe("/console/");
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
