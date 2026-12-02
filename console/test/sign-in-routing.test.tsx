import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
vi.mock("../web/components/auth-layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
import { App } from "../web/main";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("console sign-in routing", () => {
  const next = "/oauth/authorize?client_id=claude&resource=https%3A%2F%2Frun.camelai.com%2Fops%2Fmcp";

  it.each([
    { name: "legacy", identity: {} },
    { name: "password", identity: { signIn: "password" } },
    { name: "Google", identity: { signIn: "google", email: "operator@camelai.com" } },
    { name: "GitHub", identity: { signIn: "github", email: "operator@qaml.ai" } },
    { name: "non-operator", identity: { signIn: "google", email: "user@example.com" } },
    { name: "signed out", identity: undefined },
  ])("preserves the OAuth return path on explicit sign-in for a $name session", async ({ identity }) => {
    history.replaceState(null, "", `/console/sign-in?next=${encodeURIComponent(next)}`);
    const fetchMock = vi.fn(async (path: string) => {
      if (path === "/console/v2/me") {
        return identity ? json({ tenantId: "tnt_1", tenant: "test", ...identity }) : json({}, 401);
      }
      if (path === "/console/auth/methods") return json({ google: true, github: true });
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    expect((await screen.findByRole("link", { name: /Continue with Google/ })).getAttribute("href"))
      .toBe(`/console/auth/google?next=${encodeURIComponent(next)}`);
    expect(screen.getByRole("link", { name: /Continue with GitHub/ }).getAttribute("href"))
      .toBe(`/console/auth/github?next=${encodeURIComponent(next)}`);
    expect(location.pathname).toBe("/console/sign-in");
    expect(location.search).toBe(`?next=${encodeURIComponent(next)}`);
    expect(fetchMock.mock.calls.some(([path]) => path === "/console/v2/agents")).toBe(false);
  });

  it("shows a suspended account's message instead of the sign-in page", async () => {
    history.replaceState(null, "", "/console/");
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/me") {
        return json({ error: { code: "tenant_suspended", message: "This account is suspended. Contact support." } }, 403);
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(<App />);

    expect((await screen.findByRole("alert")).textContent).toBe("This account is suspended. Contact support.");
    expect(screen.getByRole("button", { name: /Sign out/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Continue with/ })).toBeNull();
  });

  it("keeps the return path while the session loads and when loading fails", async () => {
    history.replaceState(null, "", `/console/sign-in?next=${encodeURIComponent(next)}`);
    let finishLoading!: (response: Response) => void;
    const loading = new Promise<Response>(resolve => { finishLoading = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/me") return loading;
      if (path === "/console/auth/methods") return json({ google: true });
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(<App />);

    expect((await screen.findByRole("link", { name: /Continue with Google/ })).getAttribute("href"))
      .toBe(`/console/auth/google?next=${encodeURIComponent(next)}`);
    expect(location.search).toBe(`?next=${encodeURIComponent(next)}`);
    await act(async () => { finishLoading(json({}, 503)); });
    expect((await screen.findByRole("link", { name: /Continue with Google/ })).getAttribute("href"))
      .toBe(`/console/auth/google?next=${encodeURIComponent(next)}`);
  });

  it.each(["https://evil.example/", "//evil.example/", "/\\evil.example/"])(
    "does not navigate a signed-in browser to an unsafe next: %s",
    async unsafeNext => {
      history.replaceState(null, "", `/console/sign-in?next=${encodeURIComponent(unsafeNext)}`);
      vi.stubGlobal("fetch", vi.fn(async (path: string) => {
        if (path === "/console/v2/me") return json({ tenantId: "tnt_1", tenant: "test" });
        if (path === "/console/auth/methods") return json({ google: true });
        throw new Error(`Unexpected request: ${path}`);
      }));

      render(<App />);

      const login = await screen.findByRole("link", { name: /Continue with Google/ });
      expect(new URL(login.getAttribute("href")!, location.origin).pathname).toBe("/console/auth/google");
      expect(location.pathname).toBe("/console/sign-in");
    },
  );
});
