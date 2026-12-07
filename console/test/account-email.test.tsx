import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("../web/components/auth-layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
import { AccountEmailNotices, EmailVerification, VerifyEmailNotice } from "../web/components/verify-email";
import { ApiError, type Me } from "../web/lib/api";
import {
  accountEmailPage, carryEmail, countdownLabel, rememberPasswordChanged, safeNext, takeCarriedEmail, takePasswordChanged,
  waitWords,
} from "../web/lib/account-email";
import { ForgotPasswordPage, forgotProblem } from "../web/pages/forgot-password";
import { linkStatusOf, passwordProblem, ResetPasswordPage } from "../web/pages/reset-password";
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
const unverified = { email: "maya@example.com", method: "password", verified: false, canSend: true, sentAt: 1_700_000_000_000 };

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
    expect((await screen.findByText(/You're signed in as/)).textContent).toContain("ops@northwind.dev");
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

describe("forgot password", () => {
  const methods = (passwordReset: boolean) => () => json({ github: true, google: true, password: true, signup: true, passwordReset });

  it("shows Forgot password? only when the server can send resets, and carries the typed email", async () => {
    serve({ "/console/auth/methods": methods(false) });
    render(<SignIn onSignedIn={() => {}} />);
    await screen.findByLabelText("Email");
    expect(screen.queryByRole("button", { name: "Forgot password?" })).toBeNull();
    cleanup();

    serve({ "/console/auth/methods": methods(true) });
    render(<SignIn onSignedIn={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "maya@example.com" } });
    expect(screen.getByLabelText("Password")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Forgot password?" }));
    expect(location.pathname).toBe("/console/forgot-password");
    expect(takeCarriedEmail()).toBe("maya@example.com");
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
