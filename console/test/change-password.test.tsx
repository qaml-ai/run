import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeProblem } from "../web/components/change-password";
import { ApiError, type Me } from "../web/lib/api";
import { AccountPage } from "../web/pages/account";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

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

/** The Account page's reads, and `change` for the save (by default, saved). */
function serve(change: (body: Record<string, unknown>) => Response = () => json({ ok: true }), passwordReset = true) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/console/auth/email") return json({ email: "maya@example.com", method: "password", verified: true, canSend: false, sentAt: null });
    if (path === "/console/auth/methods") return json({ password: true, passwordReset });
    if (path === "/console/auth/password/change") return change(JSON.parse(String(init?.body)));
    return json({ error: { message: `unrouted ${path}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const changes = (fetchMock: ReturnType<typeof serve>) =>
  fetchMock.mock.calls.filter(([path]) => path === "/console/auth/password/change").map(([, init]) => JSON.parse(String((init as RequestInit).body)));

function openDialog() {
  const signIn = within(screen.getByRole("region", { name: "Sign-in" }));
  fireEvent.click(signIn.getByRole("button", { name: "Change password" }));
  return within(screen.getByRole("dialog", { name: "Change password" }));
}
function type(dialog: ReturnType<typeof openDialog>, current: string, next: string) {
  fireEvent.change(dialog.getByLabelText("Current password"), { target: { value: current } });
  fireEvent.change(dialog.getByLabelText("New password"), { target: { value: next } });
}
const save = (dialog: ReturnType<typeof openDialog>) => fireEvent.click(dialog.getByRole("button", { name: "Save new password" }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("change password on Settings › Account", () => {
  it("is one row in Sign-in for a password sign-in, and nothing for Google or GitHub", () => {
    serve();
    const { unmount } = render(<AccountPage me={me()} />);
    const signIn = within(screen.getByRole("region", { name: "Sign-in" }));
    expect(signIn.getAllByRole("term").map(term => term.textContent)).toEqual(["Password", "This browser", "Previous account"]);
    expect(signIn.getByText("Changing it signs you out in other browsers.")).toBeTruthy();
    // A row, not a form: no password field until the button opens one.
    expect(screen.queryByLabelText("Current password")).toBeNull();
    unmount();

    for (const signInWith of ["google", "github"] as const) {
      const { unmount: done } = render(<AccountPage me={me({ signIn: signInWith })} />);
      const section = within(screen.getByRole("region", { name: "Sign-in" }));
      expect(section.getAllByRole("term").map(term => term.textContent)).toEqual(["This browser", "Previous account"]);
      expect(section.queryByRole("button", { name: "Change password" })).toBeNull();
      expect(screen.getByText("Sign out of this browser, or bring in an account you used before.")).toBeTruthy();
      done();
    }
  });

  it("says what's missing under each field and sends nothing", async () => {
    const fetchMock = serve();
    render(<AccountPage me={me()} />);
    const dialog = openDialog();
    expect(dialog.getByText(/stay signed in here and be signed out in other browsers/)).toBeTruthy();
    save(dialog);
    expect(await dialog.findByText("Enter your current password.")).toBeTruthy();
    expect(dialog.getByText("Enter a new password.")).toBeTruthy();
    type(dialog, "old password", "short");
    save(dialog);
    expect(await dialog.findByText("Use at least 8 characters.")).toBeTruthy();
    expect(changes(fetchMock)).toEqual([]);
  });

  it("saves, closes, and says other browsers are signed out", async () => {
    const fetchMock = serve();
    render(<AccountPage me={me()} />);
    const dialog = openDialog();
    type(dialog, "old password", "correct horse battery");
    save(dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(changes(fetchMock)).toEqual([{ currentPassword: "old password", password: "correct horse battery" }]);
    expect(screen.getByText("Password changed. Other browsers are signed out.")).toBeTruthy();
  });

  it("marks a wrong current password on its field and keeps the dialog open", async () => {
    serve(() => json({ error: { code: "wrong_password", message: "Wrong current password" } }, 403));
    render(<AccountPage me={me()} />);
    const dialog = openDialog();
    type(dialog, "not it", "correct horse battery");
    save(dialog);
    expect(await dialog.findByText("That isn't your current password.")).toBeTruthy();
    const field = dialog.getByLabelText("Current password") as HTMLInputElement;
    expect(field.getAttribute("aria-invalid")).toBe("true");
    // Selected, so typing again replaces it.
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "not it".length]);
    expect(screen.getByRole("dialog", { name: "Change password" })).toBeTruthy();
    // Typing again clears the mark.
    fireEvent.change(dialog.getByLabelText("Current password"), { target: { value: "try again" } });
    expect(dialog.queryByText("That isn't your current password.")).toBeNull();
  });

  it("waits out a rate limit on the button", async () => {
    serve(() => json({ error: { code: "auth_rate_limited", message: "Too many", retryAfterSeconds: 540 } }, 429));
    render(<AccountPage me={me()} />);
    const dialog = openDialog();
    type(dialog, "old password", "correct horse battery");
    save(dialog);
    expect(await dialog.findByText("Too many tries")).toBeTruthy();
    expect(dialog.getByText(/Try again in 9 minutes\./)).toBeTruthy();
    const button = dialog.getByRole("button", { name: "Try again in 9 min" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("asks to sign in again when the session ended, without the form", async () => {
    serve(() => json({ error: { code: "unauthorized", message: "invalid_session" } }, 401));
    render(<AccountPage me={me()} />);
    const dialog = openDialog();
    type(dialog, "old password", "correct horse battery");
    save(dialog);
    const ended = within(await screen.findByRole("dialog", { name: "Sign in again" }));
    expect(ended.getByText(/your password hasn't changed/)).toBeTruthy();
    expect(ended.queryByLabelText("Current password")).toBeNull();
    fireEvent.click(ended.getByRole("button", { name: "Sign in" }));
    expect(location.pathname + location.search).toBe("/console/sign-in?next=%2Fconsole%2Fsettings%2Faccount");
  });

  it("offers Forgot password? only where a reset email can be sent", async () => {
    serve(undefined, true);
    const { unmount } = render(<AccountPage me={me()} />);
    expect(await openDialog().findByRole("link", { name: "Forgot password?" })).toBeTruthy();
    unmount();

    serve(undefined, false);
    render(<AccountPage me={me()} />);
    const dialog = openDialog();
    await waitFor(() => expect(dialog.getByLabelText("Current password")).toBeTruthy());
    expect(dialog.queryByRole("link", { name: "Forgot password?" })).toBeNull();
  });

  it("maps refusals to where they're said", () => {
    expect(changeProblem(new ApiError(403, "Wrong", "wrong_password"))).toEqual({ current: "That isn't your current password." });
    expect(changeProblem(new ApiError(429, "Too many", "auth_rate_limited", 42))).toEqual({ limited: 42 });
    expect(changeProblem(new ApiError(429, "Too many", "auth_rate_limited"))).toEqual({ limited: 60 });
    expect(changeProblem(new ApiError(400, "Bad", "invalid_password")).next).toBe("Use 8 to 256 characters.");
    expect(changeProblem(new ApiError(401, "Gone", "unauthorized"))).toEqual({ signedOut: "ended" });
    expect(changeProblem(new ApiError(409, "Elsewhere", "password_changed_elsewhere"))).toEqual({ signedOut: "elsewhere" });
    expect(changeProblem(new ApiError(503, "Down", "account_email_unavailable")).form).toMatch(/isn't available right now/);
    expect(changeProblem(new Error("boom")).form).toBe("Something went wrong on our side. Try again.");
  });
});
