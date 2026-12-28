import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("../web/components/auth-layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
import { AccountEmailNotices, EmailVerification, VerifyEmailNotice } from "../web/components/verify-email";
import { ApiError, type Me } from "../web/lib/api";
import {
  accountEmailPage, carryEmail, countdownLabel, rememberPasswordChanged, resendWaitFrom, safeNext, shortName, takeCarriedEmail,
  takePasswordChanged, verifyLinkOut, waitWords, type VerifyAnswer,
} from "../web/lib/account-email";
import { ForgotPasswordPage, forgotProblem } from "../web/pages/forgot-password";
import { linkStatusOf, passwordProblem, ResetPasswordPage } from "../web/pages/reset-password";
import { PasswordForm } from "../web/pages/password-sign-in";
import { SignIn } from "../web/pages/sign-in";
import { VerifyEmailPage } from "../web/pages/verify-email";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Route = (init?: RequestInit) => Response | Promise<Response>;
/** A fetch that answers by path; anything unrouted is a 404 the test can see. */
function serve(routes: Record<string, Route>) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    const route = routes[path];
    return route ? route(init) : json({ error: { message: `unrouted ${path}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const bodyOf = (fetchMock: ReturnType<typeof serve>, path: string) =>
  fetchMock.mock.calls.filter(([p]) => p === path).map(([, init]) => JSON.parse(String((init as RequestInit).body)));

const me = (over: Partial<Me> = {}): Me => ({
  tenantId: "tnt_6dc7f4f3add5a416",
  tenant: "tnt_6dc7f4f3add5a416",
  name: "Maya",
  balanceUsd: 5,
  tier: "free",
  busyAgents: { active: 0, limit: 5 },
  email: "maya@example.com",
  signIn: "password",
  ...over,
});
// The signup's link went out ten minutes ago: it still works, and another can be sent.
const unverified = { email: "maya@example.com", method: "password", verified: false, canSend: true, sentAt: Date.now() - 10 * 60_000 };

beforeEach(() => {
  history.replaceState(null, "", "/console/");
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  takeCarriedEmail();
  delete window.turnstile;
});

describe("account email helpers", () => {
  it("maps console paths to the account email pages", () => {
    expect(accountEmailPage("forgot-password")).toEqual({ page: "forgot" });
    expect(accountEmailPage("verify-email/abc")).toEqual({ page: "verify", token: "abc" });
    expect(accountEmailPage("reset-password/a%2Fb")).toEqual({ page: "reset", token: "a/b" });
    expect(accountEmailPage("reset-password/%E0%A4%A")).toEqual({ page: "reset", token: "%E0%A4%A" });
    expect(accountEmailPage("verify-email")).toEqual({ page: "verify", token: "" });
    expect(accountEmailPage("settings/account")).toBeUndefined();
    expect(accountEmailPage("forgot-password/x")).toBeUndefined();
  });

  it("only goes on to console pages and resumed OAuth consents after a reset", () => {
    expect(safeNext(undefined)).toBe("/console/");
    expect(safeNext("/console/agents")).toBe("/console/agents");
    expect(safeNext("/oauth/authorize?client_id=x")).toBe("/oauth/authorize?client_id=x");
    expect(safeNext("//evil.example/console/")).toBe("/console/");
    expect(safeNext("https://evil.example/")).toBe("/console/");
    expect(safeNext("/console/\\evil")).toBe("/console/");
    expect(safeNext("/v2/me")).toBe("/console/");
  });

  it("says waits the way people do, and counts them down in buttons", () => {
    expect(waitWords(undefined)).toBe("a few minutes");
    expect(waitWords(1)).toBe("1 second");
    expect(waitWords(45)).toBe("45 seconds");
    expect(waitWords(60)).toBe("a minute");
    expect(waitWords(61)).toBe("2 minutes");
    expect(waitWords(3600)).toBe("60 minutes");
    expect(waitWords(7200)).toBe("2 hours");
    expect(countdownLabel("Send again", 0)).toBe("Send again");
    expect(countdownLabel("Send again", 42)).toBe("Send again in 42s");
    expect(countdownLabel("Send again", 60)).toBe("Send again in 60s");
    expect(countdownLabel("Try again", 240)).toBe("Try again in 4 min");
  });

  it("reads a refused reset's link status from its code, else its HTTP status", () => {
    expect(linkStatusOf(new ApiError(410, "x", "reset_link_used"))).toBe("used");
    expect(linkStatusOf(new ApiError(410, "x", "replaced"))).toBe("replaced");
    expect(linkStatusOf(new ApiError(410, "x", "reset_link_replaced"))).toBe("replaced");
    expect(linkStatusOf(new ApiError(410, "x", "reset_link_expired"))).toBe("expired");
    expect(linkStatusOf(new ApiError(404, "x", "reset_link_invalid"))).toBe("invalid");
    expect(linkStatusOf(new ApiError(410, "x"))).toBe("expired");
    expect(linkStatusOf(new ApiError(404, "x"))).toBe("invalid");
    expect(linkStatusOf(new ApiError(400, "x", "invalid_password"))).toBeUndefined();
    expect(linkStatusOf(new Error("x"))).toBeUndefined();
  });

  it("checks a new password's length before saving", () => {
    expect(passwordProblem("")).toBe("Enter a new password.");
    expect(passwordProblem("short")).toBe("Use at least 8 characters.");
    expect(passwordProblem("x".repeat(257))).toBe("Use 256 characters or fewer.");
    expect(passwordProblem("correct horse")).toBeUndefined();
  });

  it("words a refused forgot-password request", () => {
    expect(forgotProblem(new ApiError(400, "x"))).toEqual({ field: "Enter a valid email address." });
    expect(forgotProblem(new ApiError(403, "x")).form).toMatch(/person/);
    expect(forgotProblem(new ApiError(429, "x", "auth_rate_limited", 240))).toEqual({ limited: 240 });
    expect(forgotProblem(new ApiError(429, "x"))).toEqual({ limited: 60 });
    expect(forgotProblem(new ApiError(500, "x")).form).toBe("The email didn't send. Try again.");
  });

  it("remembers a password change once, for ten minutes", () => {
    rememberPasswordChanged();
    expect(takePasswordChanged()).toBe(true);
    expect(takePasswordChanged()).toBe(false);
    rememberPasswordChanged();
    expect(takePasswordChanged(Date.now() + 11 * 60_000)).toBe(false);
  });

  it("carries a typed address once, in memory", () => {
    carryEmail("  ada@example.com ");
    expect(takeCarriedEmail()).toBe("ada@example.com");
    expect(takeCarriedEmail()).toBe("");
  });

  it("knows whether the last verification link still works and when another can go", () => {
    const now = Date.UTC(2026, 11, 7, 12);
    expect(verifyLinkOut(now - 23 * 3_600_000, now)).toBe(true);
    expect(verifyLinkOut(now - 25 * 3_600_000, now)).toBe(false);
    expect(verifyLinkOut(null, now)).toBe(false);
    expect(verifyLinkOut(undefined, now)).toBe(false);
    expect(resendWaitFrom(now - 15_000, now)).toBe(45);
    expect(resendWaitFrom(now - 90_000, now)).toBe(0);
    expect(resendWaitFrom(now + 600_000, now)).toBe(60);
    expect(resendWaitFrom(null, now)).toBe(0);
  });

  it("keeps a team's name to one line and cuts it at a word", () => {
    expect(shortName("Northwind Labs")).toBe("Northwind Labs");
    expect(shortName(" Northwind\n Labs ")).toBe("Northwind Labs");
    expect(shortName("Northwind Labs Platform Engineering and Developer Experience Group")).toBe("Northwind Labs Platform Engineering and Developer…");
    expect(shortName("Northwind Labs, Platform Group", 20)).toBe("Northwind Labs…");
    expect(shortName("x".repeat(70))).toBe(`${"x".repeat(59)}…`);
    expect(shortName(undefined)).toBe("");
  });
});

describe("verify notice in the console", () => {
  it("asks only for a password account's status", async () => {
    const fetchMock = serve({});
    render(<VerifyEmailNotice me={me({ signIn: "google" })} />);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the address, resends, and says where the link went", async () => {
    const fetchMock = serve({
      "/console/auth/email": () => json(unverified),
      "/console/auth/email/verify/resend": () => json({ sent: true, email: "maya@example.com" }, 202),
    });
    render(<VerifyEmailNotice me={me()} />);
    expect(await screen.findByText("Verify your email")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Open the link we sent to maya@example.com.");
    fireEvent.click(screen.getByRole("button", { name: "Resend link" }));
    expect(await screen.findByText(/We sent a new link to/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sent" }).hasAttribute("disabled")).toBe(true);
    expect(fetchMock.mock.calls.filter(([p]) => p === "/console/auth/email/verify/resend")).toHaveLength(1);
  });

  it("offers Send link when no link is out", async () => {
    serve({ "/console/auth/email": () => json({ ...unverified, sentAt: null }) });
    render(<VerifyEmailNotice me={me()} />);
    expect(await screen.findByRole("button", { name: "Send link" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Confirm maya@example.com is yours.");
  });

  it("holds Resend for the rest of the minute after signup's email, and sends again once the link is a day old", async () => {
    serve({ "/console/auth/email": () => json({ ...unverified, sentAt: Date.now() - 20_000 }) });
    render(<VerifyEmailNotice me={me()} />);
    const held = await screen.findByRole("button", { name: /^Resend in \d+s$/ });
    expect(held.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("Open the link we sent to maya@example.com.");
    cleanup();

    serve({ "/console/auth/email": () => json({ ...unverified, sentAt: Date.now() - 25 * 3_600_000 }) });
    render(<VerifyEmailNotice me={me()} />);
    expect(await screen.findByRole("button", { name: "Send link" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).not.toContain("we sent");
  });

  it("waits out a 429, counting down in the button", async () => {
    serve({
      "/console/auth/email": () => json(unverified),
      "/console/auth/email/verify/resend": () => json({ error: { code: "auth_rate_limited", message: "Slow down", retryAfterSeconds: 240 } }, 429),
    });
    render(<VerifyEmailNotice me={me()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Resend link" }));
    const wait = await screen.findByRole("button", { name: "Resend in 4 min" });
    expect(wait.hasAttribute("disabled")).toBe(true);
    // The wait is said once, on the button.
    expect(screen.getByRole("status").textContent).toContain("Open the link we sent to maya@example.com.");
    expect(screen.getByRole("status").textContent).not.toContain("minutes");
  });

  it("never points at an earlier email when the server doesn't say one is out", async () => {
    // An older server: no `sentAt` at all (JSON drops the undefined).
    serve({ "/console/auth/email": () => json({ ...unverified, sentAt: undefined }) });
    render(<VerifyEmailNotice me={me()} />);
    expect(await screen.findByRole("button", { name: "Send link" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).not.toContain("we sent");
  });

  it("says so when the email was verified meanwhile (409)", async () => {
    serve({
      "/console/auth/email": () => json(unverified),
      "/console/auth/email/verify/resend": () => json({ error: { code: "email_already_verified", message: "Already verified" } }, 409),
    });
    render(<VerifyEmailNotice me={me()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Resend link" }));
    expect(await screen.findByText("Already verified")).toBeTruthy();
  });

  it("says email can't be sent on a 503, and keeps the address", async () => {
    serve({
      "/console/auth/email": () => json(unverified),
      "/console/auth/email/verify/resend": () => json({ error: { code: "account_email_unavailable", message: "Unavailable" } }, 503),
    });
    render(<VerifyEmailNotice me={me()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Resend link" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("We can't send email right now. Open the link we sent to maya@example.com"));
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("stays away once dismissed, where email can't be sent, and once verified", async () => {
    serve({ "/console/auth/email": () => json(unverified) });
    const { unmount } = render(<VerifyEmailNotice me={me()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Verify your email")).toBeNull();
    unmount();
    render(<VerifyEmailNotice me={me()} />);
    await act(async () => {});
    expect(screen.queryByText("Verify your email")).toBeNull();
    cleanup();

    localStorage.clear();
    serve({ "/console/auth/email": () => json({ ...unverified, canSend: false }) });
    render(<VerifyEmailNotice me={me()} />);
    await act(async () => {});
    expect(screen.queryByText("Verify your email")).toBeNull();
    cleanup();

    serve({ "/console/auth/email": () => json({ ...unverified, verified: true }) });
    render(<VerifyEmailNotice me={me()} />);
    await act(async () => {});
    expect(screen.queryByText("Verify your email")).toBeNull();
  });

  it("shows the status on Settings › Account", async () => {
    serve({ "/console/auth/email": () => json(unverified) });
    render(<div><EmailVerification me={me()} /></div>);
    expect(await screen.findByText(/Not verified/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resend link" })).toBeTruthy();
    cleanup();
    serve({ "/console/auth/email": () => json({ ...unverified, verified: true }) });
    render(<div><EmailVerification me={me()} /></div>);
    expect(await screen.findByText("Verified")).toBeTruthy();
  });

  it("says once, after a reset, that other browsers were signed out", async () => {
    serve({ "/console/auth/email": () => json({ ...unverified, verified: true }) });
    rememberPasswordChanged();
    render(<AccountEmailNotices me={me()} />);
    expect(await screen.findByText("Password changed")).toBeTruthy();
    expect(screen.getByText(/Your API keys and agents keep working/)).toBeTruthy();
  });
});

describe("verify email page", () => {
  it("posts the token once and thanks a signed-out visitor", async () => {
    const fetchMock = serve({
      "/console/auth/email/verify": () => json({ status: "verified", email: "maya@example.com", signedIn: false, sameAccount: false }),
    });
    render(<VerifyEmailPage token="tok-verified-1" />);
    expect(await screen.findByRole("heading", { name: "Email verified" })).toBeTruthy();
    expect(screen.getByText(/Thanks for confirming/).textContent).toContain("maya@example.com");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(bodyOf(fetchMock, "/console/auth/email/verify")).toEqual([{ token: "tok-verified-1" }]);
  });

  it("sends a new link from an expired one, for the signed-in account", async () => {
    const fetchMock = serve({
      "/console/auth/email/verify": () => json({ status: "expired", email: "maya@example.com", signedIn: true, sameAccount: true }),
      "/console/auth/email/verify/resend": () => json({ sent: true, email: "maya@example.com" }, 202),
    });
    render(<VerifyEmailPage token="tok-expired-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Send a new link" }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([p]) => p === "/console/auth/email/verify/resend")).toHaveLength(1);
  });

  it("names who is signed in when the link is for another account, and offers to switch", async () => {
    serve({
      "/console/auth/email/verify": () => json({ status: "expired", email: "maya@example.com", signedIn: true, sameAccount: false }),
      "/console/v2/me": () => json(me({ email: "ops@northwind.dev" })),
    });
    render(<VerifyEmailPage token="tok-other-1" />);
    expect(await screen.findByRole("button", { name: "Switch account" })).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/You're signed in as/).textContent).toContain("ops@northwind.dev"));
  });

  it("can try again after a rate limit", async () => {
    let calls = 0;
    serve({
      "/console/auth/email/verify": () => (++calls === 1
        ? json({ error: { code: "auth_rate_limited", message: "Slow down" } }, 429)
        : json({ status: "already_verified", email: "maya@example.com", signedIn: false, sameAccount: false })),
    });
    render(<VerifyEmailPage token="tok-limited-1" />);
    expect(await screen.findByRole("heading", { name: "Too many tries" })).toBeTruthy();
    expect(screen.getByText("Your link still works once the wait is over.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Already verified" })).toBeTruthy();
  });
});

describe("verify email page, for a signup through a team invite", () => {
  const verifyAnswer = (answer: Partial<VerifyAnswer>) =>
    () => json({ email: "maya@example.com", signedIn: false, sameAccount: false, ...answer });
  const northwind = { teamName: "Northwind Labs", inviterName: "Ana Ruiz" };
  // Headlines keep a short team name on one line with no-break spaces; read them as spaces.
  const titled = (text: string) => ({ name: (name: string) => name.replace(/ /g, " ") === text });
  let tokens = 0;
  const page = () => render(<VerifyEmailPage token={`tok-invite-${++tokens}`} />);

  it("says they joined, with one way into the team", async () => {
    const fetchMock = serve({
      "/console/auth/email/verify": verifyAnswer({
        status: "verified", signedIn: true, sameAccount: true,
        joined: { teamId: "team_9f2", teamName: "Northwind Labs" }, next: "/console/?joined=team_9f2",
      }),
    });
    page();
    expect(await screen.findByRole("heading", titled("You've joined Northwind Labs"))).toBeTruthy();
    expect(screen.getByText("Your email is verified, and you're signed in.")).toBeTruthy();
    expect(screen.getAllByRole("button").map(button => button.textContent)).toEqual(["Go to the console"]);
    // The console says welcome; this page asks for nothing else.
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(["/console/auth/email/verify"]);
  });

  it("says Continue when the join goes on outside the console, and Sign in when the answer brought no session", async () => {
    serve({
      "/console/auth/email/verify": verifyAnswer({
        status: "verified", signedIn: true, sameAccount: true, joined: { teamId: "team_9f2", teamName: "Northwind Labs" }, next: "/oauth/authorize?client_id=app",
      }),
    });
    page();
    expect(await screen.findByRole("button", { name: "Continue" })).toBeTruthy();
    cleanup();
    serve({ "/console/auth/email/verify": verifyAnswer({ status: "verified", joined: { teamId: "team_9f2", teamName: "Northwind Labs" } }) });
    page();
    expect(await screen.findByRole("heading", titled("You've joined Northwind Labs"))).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it("explains an invite that no longer works and who to ask, with signing in as the quiet way on", async () => {
    const cases: [string, VerifyAnswer["invite"], string, string][] = [
      ["expired", northwind, "Your invite to Northwind Labs expired", "Ask Ana Ruiz for a new invite."],
      ["revoked", undefined, "Your invite was cancelled", "If you still need to join, ask the person who invited you for a new invite."],
      ["not_found", { teamName: "Northwind Labs" }, "Your invite to Northwind Labs no longer works", "Ask the person who invited you for a new invite."],
      ["team_invite_wrong_account", undefined, "Your invite didn't go through", "Ask the person who invited you for a new invite."],
    ];
    for (const [inviteError, invite, heading, ask] of cases) {
      serve({ "/console/auth/email/verify": verifyAnswer({ status: "verified", inviteError, invite }) });
      page();
      expect(await screen.findByRole("heading", titled(heading))).toBeTruthy();
      const words = screen.getByText(/^Your email is verified\./).textContent;
      expect(words).toContain(ask);
      expect(words).toContain("When it arrives, open it and sign in. You won't need to sign up again.");
      // No primary button: the next step is someone else's. Signing in is the footer's link.
      expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
      expect(screen.getByRole("button", { name: "sign in" })).toBeTruthy();
      cleanup();
    }
  });

  it("offers Sign in first when the invite was already accepted, since only they could have", async () => {
    serve({ "/console/auth/email/verify": verifyAnswer({ status: "verified", inviteError: "accepted", invite: northwind }) });
    page();
    // A short team name stays on one line in the headline.
    expect(await screen.findByRole("heading", { name: "Your invite to Northwind Labs was already accepted" })).toBeTruthy();
    expect(screen.getByText(/Only this email address can accept the invite, so you may already be in the team\./).textContent)
      .toContain("Sign in to check, or ask Ana Ruiz for a new invite.");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it("says a full team keeps the invite: ask to make room, then sign in", async () => {
    serve({ "/console/auth/email/verify": verifyAnswer({ status: "verified", inviteError: "team_full", invite: northwind }) });
    page();
    expect(await screen.findByRole("heading", titled("Northwind Labs is full"))).toBeTruthy();
    expect(screen.getByText(/^Your email is verified, but Northwind Labs/).textContent).toBe(
      "Your email is verified, but Northwind Labs can't take more people right now. Ask Ana Ruiz, who invited you, to make room, then sign in to join.",
    );
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    cleanup();
    serve({ "/console/auth/email/verify": verifyAnswer({ status: "verified", inviteError: "team_membership_limit" }) });
    page();
    expect(await screen.findByRole("heading", { name: "You're in too many teams" })).toBeTruthy();
    expect(screen.getByText(/an account can be in 50 teams at most/).textContent)
      .toContain("To join the team, sign in, leave a team you no longer need, and open the invite again.");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it("asks again when the team service was updating, instead of reusing the first answer", async () => {
    let calls = 0;
    const fetchMock = serve({
      "/console/auth/email/verify": () => json(++calls === 1
        ? { status: "verified", email: "maya@example.com", signedIn: false, sameAccount: false, inviteError: "unavailable", invite: northwind }
        : { status: "already_verified", email: "maya@example.com", signedIn: true, sameAccount: true, invite: northwind,
          joined: { teamId: "team_9f2", teamName: "Northwind Labs" }, next: "/console/?joined=team_9f2" }),
    });
    page();
    expect(await screen.findByRole("heading", titled("We couldn't add you to Northwind Labs yet"))).toBeTruthy();
    expect(screen.getByText(/^Your email is verified, but adding you/).textContent)
      .toBe("Your email is verified, but adding you to Northwind Labs didn't finish on our side. It usually works on the next try.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", titled("You've joined Northwind Labs"))).toBeTruthy();
    expect(bodyOf(fetchMock, "/console/auth/email/verify")).toHaveLength(2);
  });

  it("goes to the console from a failed invite when the answer signed them in", async () => {
    serve({ "/console/auth/email/verify": verifyAnswer({ status: "verified", signedIn: true, sameAccount: true, inviteError: "expired" }) });
    page();
    expect(await screen.findByRole("heading", { name: "Your invite expired" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Go to the console" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "sign in" })).toBeNull();
  });
});

describe("verify email page, for an invite signup opened in another browser", () => {
  const northwind = { teamName: "Northwind Labs", inviterName: "Ana Ruiz" };
  const titled = (text: string) => ({ name: (name: string) => name.replace(/\u00a0/g, " ") === text });
  const signInRequired = { status: "sign_in_required", email: "maya@example.com", signedIn: false, sameAccount: false, invite: northwind };
  let tokens = 0;

  it("asks for the password before verifying or joining, then joins with it", async () => {
    const token = `tok-join-${++tokens}`;
    const fetchMock = serve({
      "/console/auth/email/verify": init => {
        const body = JSON.parse(String(init?.body));
        if (!body.password) return json(signInRequired);
        if (body.password !== "correct horse battery") return json({ error: { code: "unauthorized", message: "Wrong password" } }, 401);
        return json({ status: "verified", email: "maya@example.com", signedIn: true, sameAccount: false, invite: northwind,
          joined: { teamId: "team_9f2", teamName: "Northwind Labs" }, next: "/console/?joined=team_9f2" });
      },
    });
    render(<VerifyEmailPage token={token} />);
    expect(await screen.findByRole("heading", titled("Sign in to join Northwind Labs"))).toBeTruthy();
    expect(screen.getByText(/^For$/).textContent).toBe("For maya@example.com");
    expect(screen.getByText(/^You opened this link in a different browser/)).toBeTruthy();
    const field = screen.getByLabelText("Password");
    fireEvent.click(screen.getByRole("button", { name: "Sign in and join" }));
    expect(screen.getByRole("alert").textContent).toBe("Enter your password.");
    expect(bodyOf(fetchMock, "/console/auth/email/verify")).toEqual([{ token }]);

    fireEvent.change(field, { target: { value: "wrong password" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in and join" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That password isn't right.");
    expect((field as HTMLInputElement).value).toBe("");

    fireEvent.change(field, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in and join" }));
    expect(await screen.findByRole("heading", titled("You've joined Northwind Labs"))).toBeTruthy();
    expect(bodyOf(fetchMock, "/console/auth/email/verify")).toEqual([
      { token }, { token, password: "wrong password" }, { token, password: "correct horse battery" },
    ]);
  });

  it("sends an owner who never chose the password to reset it, with the address filled in", async () => {
    serve({ "/console/auth/email/verify": () => json(signInRequired) });
    render(<VerifyEmailPage token={`tok-join-${++tokens}`} />);
    expect((await screen.findByText(/^Never chose a password\?/)).textContent)
      .toBe("Never chose a password? Use Forgot password to set one. You'll still join Northwind Labs.");
    // One way to a reset, beside the field.
    expect(screen.queryByRole("button", { name: "Set one by email" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
    expect(location.pathname).toBe("/console/forgot-password");
    expect(takeCarriedEmail()).toBe("maya@example.com");
    history.replaceState(null, "", "/console/");
  });

  it("waits out a rate limit on the password, counting down on the button", async () => {
    serve({
      "/console/auth/email/verify": init => JSON.parse(String(init?.body)).password
        ? json({ error: { code: "auth_rate_limited", message: "Slow down", retryAfterSeconds: 120 } }, 429)
        : json(signInRequired),
    });
    render(<VerifyEmailPage token={`tok-join-${++tokens}`} />);
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in and join" }));
    expect((await screen.findByRole("button", { name: "Sign in and join in 2 min" })).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Too many tries")).toBeTruthy();
  });
});

describe("verify email page, for a password signup opened in a browser that isn't signed in to it", () => {
  const signInRequired = { status: "sign_in_required", email: "maya@example.com", signedIn: false, sameAccount: false };
  let tokens = 0;

  it("asks for the password before verifying, says why, and names no team", async () => {
    const token = `tok-verify-${++tokens}`;
    const fetchMock = serve({
      "/console/auth/email/verify": init => {
        const body = JSON.parse(String(init?.body));
        if (!body.password) return json(signInRequired);
        if (body.password !== "correct horse battery") return json({ error: { code: "unauthorized", message: "Wrong password" } }, 401);
        return json({ status: "verified", email: "maya@example.com", signedIn: false, sameAccount: false });
      },
    });
    render(<VerifyEmailPage token={token} />);
    expect(await screen.findByRole("heading", { name: "Verify your email" })).toBeTruthy();
    expect(screen.getByText(/^For$/).textContent).toBe("For maya@example.com");
    expect(screen.getByText(/^You opened this link/).textContent).toBe(
      "You opened this link in a browser that isn't signed in to this account, so enter your password to confirm it's you.",
    );
    expect(screen.queryByText(/join/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in and join" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrong password" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify email" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That password isn't right.");

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify email" }));
    expect(await screen.findByRole("heading", { name: "Email verified" })).toBeTruthy();
    expect(bodyOf(fetchMock, "/console/auth/email/verify")).toEqual([
      { token }, { token, password: "wrong password" }, { token, password: "correct horse battery" },
    ]);
    // Sign-in starts with the address filled in.
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(location.pathname).toBe("/console/sign-in");
    expect(takeCarriedEmail()).toBe("maya@example.com");
    history.replaceState(null, "", "/console/");
  });

  it("offers a reset to an owner who never chose the password, which verifies too", async () => {
    serve({ "/console/auth/email/verify": () => json(signInRequired) });
    render(<VerifyEmailPage token={`tok-verify-${++tokens}`} />);
    expect((await screen.findByText(/^Never chose a password\?/)).textContent)
      .toBe("Never chose a password? Use Forgot password to set one. That verifies your email too.");
    fireEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
    expect(location.pathname).toBe("/console/forgot-password");
    expect(takeCarriedEmail()).toBe("maya@example.com");
    history.replaceState(null, "", "/console/");
  });

  it("says the server failed without blaming the password", async () => {
    serve({
      "/console/auth/email/verify": init => JSON.parse(String(init?.body)).password
        ? json({ error: { code: "account_email_unavailable", message: "Unavailable" } }, 503)
        : json(signInRequired),
    });
    render(<VerifyEmailPage token={`tok-verify-${++tokens}`} />);
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify email" }));
    expect(await screen.findByText("Not verified")).toBeTruthy();
    expect(screen.getByText("Something went wrong on our side. Try again.")).toBeTruthy();
  });
});

describe("verify email page, signed out with a link that no longer works", () => {
  const methods = (siteKey: string | null = null) =>
    () => json({ github: true, google: true, password: true, signup: true, passwordReset: true, turnstile_site_key: siteKey });
  const expired = (over: Partial<VerifyAnswer> = {}) =>
    () => json({ status: "expired", email: "maya@example.com", signedIn: false, sameAccount: false, ...over });
  let tokens = 0;
  const page = () => render(<VerifyEmailPage token={`tok-out-${++tokens}`} />);

  it("sends a new link to the link's address, then says where it went", async () => {
    const fetchMock = serve({
      "/console/auth/email/verify": expired(),
      "/console/auth/methods": methods(),
      "/console/auth/email/verify/resend": () => json({ sent: true }, 202),
    });
    page();
    expect((await screen.findByText(/^Verification links work for 24 hours\./)).textContent)
      .toBe("Verification links work for 24 hours. Send a new one to maya@example.com.");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send a new link" }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(bodyOf(fetchMock, "/console/auth/email/verify/resend")).toEqual([{ email: "maya@example.com" }]);
    expect(screen.getByText(/^We sent a new link to/).textContent).toBe("We sent a new link to maya@example.com. It works for 24 hours.");
    // Send again waits out the minute.
    fireEvent.click(screen.getByRole("button", { name: "Didn't get it?" }));
    expect((await screen.findByRole("button", { name: /^Send again in \d+s$/ })).hasAttribute("disabled")).toBe(true);
  });

  it("says the new link still joins the team, and offers no sign-in an invite signup can't use", async () => {
    serve({
      "/console/auth/email/verify": expired({ invite: { teamName: "Northwind Labs", inviterName: "Ana Ruiz" } }),
      "/console/auth/methods": methods(),
      "/console/auth/email/verify/resend": () => json({ sent: true }, 202),
    });
    page();
    expect((await screen.findByText(/^Verification links work for 24 hours\./)).textContent)
      .toContain("Send a new one to maya@example.com. The new link also adds you to Northwind Labs.");
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send a new link" }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("waits for the person check before sending, and points at the box when it asks for a click", async () => {
    let options: Record<string, unknown> = {};
    window.turnstile = { render: vi.fn((_element, value) => { options = value; return "test-widget"; }), remove: vi.fn() };
    const fetchMock = serve({
      "/console/auth/email/verify": expired(),
      "/console/auth/methods": methods("test-only-site-key"),
      "/console/auth/email/verify/resend": () => json({ sent: true }, 202),
    });
    page();
    const button = await screen.findByRole("button", { name: "Send a new link" });
    await waitFor(() => expect(options.action).toBe("verify_resend"));
    expect(options.appearance).toBe("interaction-only");
    fireEvent.click(button);
    // Queued: the button reads as sending, and nothing posts without a token.
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(bodyOf(fetchMock, "/console/auth/email/verify/resend")).toEqual([]);
    act(() => (options["before-interactive-callback"] as () => void)());
    expect(screen.getByText("Check the box to send the link.")).toBeTruthy();
    // Still held: a second press can't send twice.
    expect(button.hasAttribute("disabled")).toBe(true);
    act(() => (options.callback as (token: string) => void)("test-only-token"));
    await waitFor(() => expect(bodyOf(fetchMock, "/console/auth/email/verify/resend")).toEqual([{ email: "maya@example.com", turnstileToken: "test-only-token" }]));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy();
  });

  it("words a refused send: a rate limit counts down, a failed check and a 503 say so", async () => {
    const cases: [Response, string, string][] = [
      [json({ error: { code: "auth_rate_limited", message: "Slow down", retryAfterSeconds: 120 } }, 429), "Sending is paused after several tries. If a newer email arrived, use its link.", "Send a new link in 2 min"],
      [json({ error: { code: "turnstile_failed", message: "No" } }, 403), "We couldn't check that you're a person. Try again.", "Send a new link"],
      [json({ error: { code: "account_email_unavailable", message: "Unavailable" } }, 503), "Email can't be sent right now. Try again later.", "Send a new link"],
    ];
    for (const [answer, words, label] of cases) {
      serve({ "/console/auth/email/verify": expired(), "/console/auth/methods": methods(), "/console/auth/email/verify/resend": () => answer });
      page();
      fireEvent.click(await screen.findByRole("button", { name: "Send a new link" }));
      expect(await screen.findByText(words)).toBeTruthy();
      expect(screen.getByRole("button", { name: label }).hasAttribute("disabled")).toBe(label !== "Send a new link");
      expect(screen.getByRole("heading", { name: "This link has expired" })).toBeTruthy();
      cleanup();
    }
  });

  it("puts a new link for a replaced one behind Can't find it?", async () => {
    const fetchMock = serve({
      "/console/auth/email/verify": expired({ status: "replaced", invite: { teamName: "Northwind Labs" } }),
      "/console/auth/methods": methods(),
      "/console/auth/email/verify/resend": () => json({ sent: true }, 202),
    });
    page();
    expect((await screen.findByText(/^We sent you a newer verification email/)).textContent).toContain("Use the link in the newest email to join Northwind Labs.");
    expect(screen.queryByRole("button", { name: "Send a new link" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Can't find it?" }));
    expect((await screen.findByText(/^Check your spam folder for it/)).textContent).toBe("Check your spam folder for it, or send a new link to maya@example.com.");
    fireEvent.click(screen.getByRole("button", { name: "Send a new link" }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(bodyOf(fetchMock, "/console/auth/email/verify/resend")).toEqual([{ email: "maya@example.com" }]);
  });
});

describe("reset password page", () => {
  it("checks the link, refuses a short password, then saves and remembers the change", async () => {
    const fetchMock = serve({
      "/console/auth/password/reset/check": () => json({ status: "valid", email: "maya@example.com", expiresAt: Date.now() + 1_800_000 }),
      "/console/auth/password/reset": () => json({ ok: true, next: "/console/" }),
    });
    render(<ResetPasswordPage token="tok-reset-1" />);
    expect(await screen.findByRole("heading", { name: "Choose a new password" })).toBeTruthy();
    const field = screen.getByLabelText("New password");
    fireEvent.change(field, { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    expect(screen.getByRole("alert").textContent).toBe("Use at least 8 characters.");
    expect(bodyOf(fetchMock, "/console/auth/password/reset")).toEqual([]);

    fireEvent.change(field, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    await waitFor(() => expect(bodyOf(fetchMock, "/console/auth/password/reset")).toEqual([{ token: "tok-reset-1", password: "correct horse battery" }]));
    await waitFor(() => expect(sessionStorage.getItem("camelrun:password-changed")).toBeTruthy());
    expect(bodyOf(fetchMock, "/console/auth/password/reset/check")).toEqual([{ token: "tok-reset-1" }]);
  });

  it("says plainly when the link expired while choosing", async () => {
    serve({
      "/console/auth/password/reset/check": () => json({ status: "valid", email: "maya@example.com", expiresAt: Date.now() + 1_000 }),
      "/console/auth/password/reset": () => json({ error: { code: "reset_link_expired", message: "Expired" } }, 410),
    });
    render(<ResetPasswordPage token="tok-reset-2" />);
    fireEvent.change(await screen.findByLabelText("New password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    expect(await screen.findByRole("heading", { name: "This link has expired" })).toBeTruthy();
    expect(screen.getByText("Your new password wasn't saved.")).toBeTruthy();
    // A new link starts from the address the link was for.
    fireEvent.click(screen.getByRole("button", { name: "Send a new link" }));
    expect(location.pathname).toBe("/console/forgot-password");
    expect(takeCarriedEmail()).toBe("maya@example.com");
  });

  it("explains a used and a replaced link", async () => {
    serve({ "/console/auth/password/reset/check": () => json({ status: "used" }) });
    render(<ResetPasswordPage token="tok-used-1" />);
    expect(await screen.findByRole("heading", { name: "This link was already used" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reset it again" })).toBeTruthy();
    cleanup();
    serve({ "/console/auth/password/reset/check": () => json({ status: "replaced" }) });
    render(<ResetPasswordPage token="tok-replaced-1" />);
    expect(await screen.findByRole("heading", { name: "There's a newer link" })).toBeTruthy();
    // They can't sign in, so the way on is a link.
    expect(screen.getByRole("button", { name: "Send a new link" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to sign in" })).toBeTruthy();
  });

  it("explains a link used elsewhere while choosing a password", async () => {
    serve({
      "/console/auth/password/reset/check": () => json({ status: "valid", email: "maya@example.com", expiresAt: Date.now() + 1_800_000 }),
      "/console/auth/password/reset": () => json({ error: { code: "reset_link_used", message: "Used" } }, 410),
    });
    render(<ResetPasswordPage token="tok-reset-used" />);
    fireEvent.change(await screen.findByLabelText("New password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    expect(await screen.findByRole("heading", { name: "This link was already used" })).toBeTruthy();
    expect(screen.getByText(/Your new password wasn't saved: the link was used/)).toBeTruthy();
  });

  it("explains a replaced or unknown link found on save", async () => {
    for (const [answer, heading] of [
      [json({ error: { code: "reset_link_replaced", message: "Replaced" } }, 410), "There's a newer link"],
      [json({ error: { code: "reset_link_invalid", message: "Invalid" } }, 404), "This link doesn't work"],
    ] as const) {
      serve({
        "/console/auth/password/reset/check": () => json({ status: "valid", email: "maya@example.com", expiresAt: Date.now() + 1_800_000 }),
        "/console/auth/password/reset": () => answer,
      });
      render(<ResetPasswordPage token={`tok-reset-${heading}`} />);
      fireEvent.change(await screen.findByLabelText("New password"), { target: { value: "correct horse battery" } });
      fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
      expect(await screen.findByRole("heading", { name: heading })).toBeTruthy();
      cleanup();
    }
  });

  it("waits out a rate limit on save, counting down on the button", async () => {
    serve({
      "/console/auth/password/reset/check": () => json({ status: "valid", email: "maya@example.com", expiresAt: Date.now() + 1_800_000 }),
      "/console/auth/password/reset": () => json({ error: { code: "auth_rate_limited", message: "Slow down", retryAfterSeconds: 300 } }, 429),
    });
    render(<ResetPasswordPage token="tok-reset-429" />);
    fireEvent.change(await screen.findByLabelText("New password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    expect((await screen.findByRole("button", { name: "Save new password in 5 min" })).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Too many tries")).toBeTruthy();
  });

  it("says what happened before leaving for an app's consent", async () => {
    serve({
      "/console/auth/password/reset/check": () => json({ status: "valid", email: "maya@example.com", expiresAt: Date.now() + 1_800_000 }),
      "/console/auth/password/reset": () => json({ ok: true, next: "/oauth/authorize?client_id=app" }),
    });
    render(<ResetPasswordPage token="tok-reset-3" />);
    fireEvent.change(await screen.findByLabelText("New password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
    expect(await screen.findByRole("heading", { name: "Password changed" })).toBeTruthy();
    expect(screen.getByText(/Your API keys and agents keep working/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Finish connecting your app" })).toBeTruthy();
    expect(sessionStorage.getItem("camelrun:password-changed")).toBeNull();
  });
});

describe("reset password page, for an invite signup the team couldn't take yet", () => {
  const check = () => json({ status: "valid", email: "maya@example.com", expiresAt: Date.now() + 1_800_000 });
  const save = async (token: string) => {
    render(<ResetPasswordPage token={token} />);
    fireEvent.change(await screen.findByLabelText("New password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
  };

  it("says the password changed and why they aren't in the team, without signing in", async () => {
    serve({
      "/console/auth/password/reset/check": check,
      "/console/auth/password/reset": () => json({ ok: true, signedIn: false, inviteError: "team_full", invite: { teamName: "Northwind Labs", inviterName: "Ana Ruiz" } }),
    });
    await save("tok-reset-full");
    expect(await screen.findByRole("heading", { name: "Password changed" })).toBeTruthy();
    expect(screen.getByText(/^Your new password is saved/).textContent).toBe(
      "Your new password is saved, but Northwind Labs is full right now, so you aren't in it yet. Ask Ana Ruiz, who invited you, to make room, then sign in to join.",
    );
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(sessionStorage.getItem("camelrun:password-changed")).toBeNull();
  });

  it("says signing in finishes joining when it didn't finish", async () => {
    serve({
      "/console/auth/password/reset/check": check,
      "/console/auth/password/reset": () => json({ ok: true, signedIn: false, inviteError: "unavailable" }),
    });
    await save("tok-reset-later");
    expect(await screen.findByRole("heading", { name: "Password changed" })).toBeTruthy();
    expect(screen.getByText(/^Your new password is saved/).textContent).toBe(
      "Your new password is saved, but adding you to the team didn't finish on our side. Sign in with your new password to finish joining. If that doesn't work, wait a minute and try again.",
    );
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });
});

describe("forgot password", () => {
  const methods = (passwordReset: boolean) => () => json({ github: true, google: true, password: true, signup: true, passwordReset });

  it("shows Forgot password? only when the server can send resets, and carries the typed email", async () => {
    serve({ "/console/auth/methods": methods(false) });
    render(<SignIn onSignedIn={() => {}} />);
    await screen.findByLabelText("Email");
    expect(screen.queryByRole("link", { name: "Forgot password?" })).toBeNull();
    cleanup();

    serve({ "/console/auth/methods": methods(true) });
    render(<SignIn onSignedIn={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "maya@example.com" } });
    expect(screen.getByLabelText("Password")).toBeTruthy();
    const link = await screen.findByRole("link", { name: "Forgot password?" });
    expect(screen.getAllByRole("link", { name: "Forgot password?" })).toHaveLength(1);
    fireEvent.click(link);
    expect(location.pathname).toBe("/console/forgot-password");
    expect(takeCarriedEmail()).toBe("maya@example.com");
  });

  it("from an invite's sign-in, opens the reset with the invited address and the invite as next", async () => {
    const token = "inv_Q2x";
    const next = `/console/invite/${token}`;
    render(
      <PasswordForm
        onSignedIn={() => {}}
        defaultEmail="maya@example.com"
        lockEmail
        teamInvite={token}
        forgotPasswordHref={`/console/forgot-password?next=${encodeURIComponent(next)}`}
      />,
    );
    // One "Forgot password?" on the form, even where the server can send resets.
    expect(screen.getAllByRole("link", { name: "Forgot password?" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("link", { name: "Forgot password?" }));
    expect(location.pathname).toBe("/console/forgot-password");
    expect(new URLSearchParams(location.search).get("next")).toBe(next);
    expect(takeCarriedEmail()).toBe("maya@example.com");

    // The forgot page sends that next, so the reset email and the reset return to the invite.
    const fetchMock = serve({
      "/console/auth/methods": methods(true),
      "/console/auth/password/forgot": () => json({ ok: true }, 202),
    });
    carryEmail("maya@example.com");
    cleanup();
    render(<ForgotPasswordPage />);
    await screen.findByLabelText("Email");
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    await screen.findByRole("heading", { name: "Check your email" });
    expect(bodyOf(fetchMock, "/console/auth/password/forgot")).toEqual([{ email: "maya@example.com", next }]);
  });

  it("asks for a reset and answers the same either way", async () => {
    const fetchMock = serve({
      "/console/auth/methods": methods(true),
      "/console/auth/password/forgot": () => json({ ok: true }, 202),
    });
    carryEmail("maya@example.com");
    render(<ForgotPasswordPage />);
    expect((await screen.findByLabelText("Email") as HTMLInputElement).value).toBe("maya@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(screen.getByText(/has a camelRun account, a reset link is on its way/)).toBeTruthy();
    expect(bodyOf(fetchMock, "/console/auth/password/forgot")).toEqual([{ email: "maya@example.com" }]);
    // Send again waits out the minute.
    fireEvent.click(screen.getByRole("button", { name: "Didn't get it?" }));
    expect((await screen.findByRole("button", { name: /^Send again in \d+s$/ })).hasAttribute("disabled")).toBe(true);
  });

  it("says when to try again after a rate limit", async () => {
    serve({
      "/console/auth/methods": methods(true),
      "/console/auth/password/forgot": () => json({ error: { code: "auth_rate_limited", message: "Slow down", retryAfterSeconds: 120 } }, 429),
    });
    render(<ForgotPasswordPage />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "maya@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect((await screen.findByRole("button", { name: "Send reset link in 2 min" })).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Too many tries")).toBeTruthy();
    expect(screen.getByText("If we already sent you a link, the newest one still works.")).toBeTruthy();
  });

  it("says reset isn't available where the server can't send email", async () => {
    serve({ "/console/auth/methods": methods(false) });
    render(<ForgotPasswordPage />);
    expect(await screen.findByRole("heading", { name: "Password reset isn't available" })).toBeTruthy();
  });
});
