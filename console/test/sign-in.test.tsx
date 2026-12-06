import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("../web/components/auth-layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
import { SignIn, signInError } from "../web/pages/sign-in";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  history.replaceState(null, "", "/console/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("v2 console sign-in (GitHub, Google, Email/Password)", () => {
  it("renders GitHub, Google, and email/password sign-in without an API key input", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ github: true, google: true, password: true, signup: true, open: true })),
    );

    render(<SignIn onSignedIn={() => {}} />);

    const gh = await screen.findByRole("link", { name: /Continue with GitHub/ });
    const google = screen.getByRole("link", { name: /Continue with Google/ });
    expect(gh.getAttribute("href")).toBe("/console/auth/github");
    expect(google.getAttribute("href")).toBe("/console/auth/google");
    expect(screen.getByRole("button", { name: "Sign in with email" })).toBeTruthy();
    expect(screen.queryByLabelText(/API key/i)).toBeNull();
  });

  it("signs in with email and password via POST /console/auth/password", async () => {
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === "/console/auth/methods") return json({ github: true, google: true, password: true, signup: true });
      if (path === "/console/auth/password") return json({ ok: true, tenant: "tnt_1" });
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const onSignedIn = vi.fn();

    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct-horse-battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with email" }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    const call = fetchMock.mock.calls.find(([p]) => p === "/console/auth/password");
    expect(call).toBeTruthy();
    expect((call![1] as RequestInit).headers).toMatchObject({ "X-Agent-Runtime-Console": "1" });
    expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({
      email: "ada@example.com",
      password: "correct-horse-battery",
    });
  });

  it("switches to sign-up at /console/signup and creates an account via POST /console/auth/signup", async () => {
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === "/console/auth/methods") return json({ github: true, google: true, password: true, signup: true });
      if (path === "/console/auth/signup") return json({ ok: true, tenant: "tnt_new" }, 201);
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const onSignedIn = vi.fn();

    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign up with email" }));
    expect(location.pathname).toBe("/console/signup");
    expect(screen.getByText("Create your camelRun account")).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: "Ada Lovelace" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "supersecret123" } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    const call = fetchMock.mock.calls.find(([p]) => p === "/console/auth/signup");
    expect(call).toBeTruthy();
    expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({
      email: "ada@example.com",
      password: "supersecret123",
      name: "Ada Lovelace",
    });
  });

  it("shows error message on failed email sign-in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/console/auth/methods") return json({ github: false, google: false, password: true, signup: true });
        return json({ error: { code: "unauthorized", message: "Wrong email or password" } }, 401);
      }),
    );

    render(<SignIn onSignedIn={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrongpass" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with email" }));

    expect(await screen.findByText("Wrong email or password")).toBeTruthy();
  });

  it("propagates ?ref= and external document.referrer to OAuth links and email sign-up", async () => {
    history.replaceState(null, "", "/console/?ref=run-slack");
    const origReferrer = Object.getOwnPropertyDescriptor(document, "referrer");
    Object.defineProperty(document, "referrer", { value: "https://www.example.org/blog/agents", configurable: true });
    try {
      const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
        if (path === "/console/auth/methods") return json({ github: true, google: true, password: true, signup: true });
        if (path === "/console/auth/signup") return json({ ok: true, tenant: "tnt_ref" }, 201);
        return json({});
      });
      vi.stubGlobal("fetch", fetchMock);
      const onSignedIn = vi.fn();

      render(<SignIn onSignedIn={onSignedIn} />);

      const gh = await screen.findByRole("link", { name: /Continue with GitHub/ });
      const google = screen.getByRole("link", { name: /Continue with Google/ });
      expect(gh.getAttribute("href")).toBe("/console/auth/github?ref=run-slack&from=www.example.org");
      expect(google.getAttribute("href")).toBe("/console/auth/google?ref=run-slack&from=www.example.org");

      fireEvent.click(screen.getByRole("button", { name: "Sign up with email" }));
      fireEvent.change(screen.getByLabelText("Email"), { target: { value: "ref@example.com" } });
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "supersecret123" } });
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));

      await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
      const call = fetchMock.mock.calls.find(([p]) => p === "/console/auth/signup");
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({
        email: "ref@example.com",
        password: "supersecret123",
        ref: "run-slack",
        from: "www.example.org",
      });
    } finally {
      if (origReferrer) Object.defineProperty(document, "referrer", origReferrer);
      else Object.defineProperty(document, "referrer", { value: "", configurable: true });
    }
  });
});

it("oauth_only signup displays provider signup and preserves the existing password login form", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ github: true, google: true, password: true, signup: false, signup_mode: "oauth_only" })));
  render(<SignIn onSignedIn={() => {}} />);
  expect(await screen.findByRole("button", { name: "Sign in with email" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Sign up with email" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Sign up" }));
  expect(screen.getByText(/Create your account with GitHub or Google/)).toBeTruthy();
  expect(screen.queryByLabelText("Password")).toBeNull();
  expect(screen.getByRole("link", { name: /Continue with GitHub/ })).toBeTruthy();
});

it("invite mode shows one invite input for new accounts", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ github: true, google: true, password: true, signup: true, signup_mode: "invite" })));
  render(<SignIn onSignedIn={() => {}} />);
  expect(await screen.findByLabelText(/Invite code/)).toBeTruthy();
  expect(screen.getAllByLabelText(/Invite code/)).toHaveLength(1);
  expect(screen.getByText("New accounts require an operator-issued invite code.")).toBeTruthy();
});

it("shows one Turnstile, on the email form, and never gates GitHub or Google on it", async () => {
  const actions: string[] = [];
  const origTurnstile = window.turnstile;
  window.turnstile = {
    render: (_container: HTMLElement, options: Record<string, unknown>) => {
      actions.push(String(options.action));
      return `widget-${actions.length}`;
    },
    remove: vi.fn((_widget: string) => {}),
  };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path === "/console/auth/methods"
    ? json({ github: true, google: true, password: true, signup: false, signup_mode: "oauth_only", turnstile_site_key: "test-site-key" })
    : json({ error: { code: "retry", message: "Please retry shortly." } }, 503)));
  try {
    render(<SignIn onSignedIn={() => {}} />);
    const gh = await screen.findByRole("link", { name: /Continue with GitHub/ });
    const google = screen.getByRole("link", { name: /Continue with Google/ });
    // OAuth is usable straight away: GitHub and Google run their own bot checks.
    expect(gh.getAttribute("aria-disabled")).toBe("false");
    expect(google.getAttribute("aria-disabled")).toBe("false");
    await waitFor(() => expect(actions).toEqual(["signin"]));
  } finally {
    window.turnstile = origTurnstile;
  }
});

it("submits password sign-in while a configured Turnstile token is unavailable", async () => {
  const fetchMock = vi.fn(async (path: string) => path === "/console/auth/methods"
    ? json({ password: true, turnstile_site_key: "test-site-key" })
    : json({ error: { message: "Complete the security check and try again." } }, 403));
  vi.stubGlobal("fetch", fetchMock);
  render(<SignIn onSignedIn={() => {}} />);
  fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "person@example.com" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "test-password" } });
  const button = screen.getByRole("button", { name: "Sign in with email" });
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  expect(await screen.findByText("Complete the security check and try again.")).toBeTruthy();
  const call = fetchMock.mock.calls.find(([path]) => path === "/console/auth/password") as unknown as [string, RequestInit];
  expect(JSON.parse(String(call[1].body)).turnstileToken).toBe("");
});

describe("sign-in and sign-up copy and validation", () => {
  function stubSignInMethods() {
    const fetchMock = vi.fn(async (path: string) => {
      if (path !== "/console/auth/methods") throw new Error(`Unexpected request: ${path}`);
      return json({ github: true, google: true, password: true, signup: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("shows a heading and a subtitle for each mode", async () => {
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);
    const signupButton = await screen.findByRole("button", { name: "Sign up with email" });

    expect(screen.getByRole("heading", { level: 1, name: "Sign in to camelRun" })).toBeTruthy();
    expect(screen.getByText("Sign in or create an account to host AI agents that remember.")).toBeTruthy();
    expect(screen.getByText(/^Prefer email\?/)).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "camelRun" })).toBeNull();

    fireEvent.click(signupButton);

    expect(screen.getByRole("heading", { level: 1, name: "Create your camelRun account" })).toBeTruthy();
    expect(screen.getByText("Host AI agents that remember, and run them from your code.")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "camelRun" })).toBeNull();
  });

  it("renders a cancellation sentence for access_denied", async () => {
    history.replaceState(null, "", "/console/?error=access_denied");
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);

    expect(await screen.findByText("Sign-in was cancelled. Try again, or sign in with email.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("access_denied");
  });

  it("says new accounts start with starter credit", async () => {
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);

    expect(await screen.findByText((_, node) => node?.tagName === "P" && node.textContent === "New accounts include $1 of starter credit, no card needed.")).toBeTruthy();
  });

  it("allows an empty sign-in form to show validation without sending a password request", async () => {
    const fetchMock = stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);

    const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Sign in with email" });
    expect(button).toBeInstanceOf(HTMLButtonElement);
    expect(button.disabled).toBe(false);
    fireEvent.click(button);

    expect(screen.getByText("Enter your email and password.")).toBeTruthy();
    expect(fetchMock.mock.calls.map(([path]) => path)).not.toContain("/console/auth/password");
  });

  it("enables account creation before typing and validates short passwords locally", async () => {
    const fetchMock = stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign up with email" }));

    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Create account" });
    expect(button.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "abc" } });
    fireEvent.click(button);

    expect(screen.getByText("Use a password of at least 8 characters.")).toBeTruthy();
    expect(fetchMock.mock.calls.map(([path]) => path)).not.toContain("/console/auth/signup");
  });
});

describe("signInError", () => {
  it("explains cancellation and offers email when available", () => {
    expect(signInError("access_denied", { email: true })).toBe("Sign-in was cancelled. Try again, or sign in with email.");
    expect(signInError("access_denied")).toBe("Sign-in was cancelled. Try again.");
    expect(signInError("GitHub sign-in was cancelled", { email: true })).toBe("GitHub sign-in was cancelled. Try again, or sign in with email.");
    expect(signInError("Google sign-in was cancelled")).toBe("Google sign-in was cancelled. Try again.");
  });

  it("explains expired attempts, unavailable providers, and unrecognized codes", () => {
    expect(signInError("Sign-in expired or was tampered with; try again")).toBe("Your sign-in expired before it finished. Try again.");
    expect(signInError("Sign-in expired or was tampered with; try again", { lostApp: true })).toBe(
      "Your sign-in expired before it finished. Try again. Connecting ChatGPT, Codex or Claude? Start the connection again from that app.",
    );
    expect(signInError("GitHub sign-in is not configured", { email: true })).toBe("GitHub sign-in isn't available right now. Sign in with email instead.");
    expect(signInError("server_error")).toBe("Sign-in didn't finish. Try again.");
  });

  it("adds a missing period to server sentences and preserves punctuated or empty messages", () => {
    const sentence = "Your session changed while linking; sign in and try again";
    expect(signInError(sentence)).toBe(`${sentence}.`);
    expect(signInError(`${sentence}.`)).toBe(`${sentence}.`);
    expect(signInError("")).toBe("");
  });
});

describe("acceptedNext", () => {
  it("follows the asked next, or a consent the server resumed for this browser, and nothing else", async () => {
    const { acceptedNext } = await import("../web/pages/password-sign-in");
    expect(acceptedNext(undefined, "/console/agents")).toBeUndefined();
    expect(acceptedNext("/console/agents", "/console/agents")).toBe("/console/agents");
    expect(acceptedNext("/console/billing", "/console/agents")).toBeUndefined();
    expect(acceptedNext("/oauth/authorize?client_id=mcp_1&state=s", undefined)).toBe("/oauth/authorize?client_id=mcp_1&state=s");
    expect(acceptedNext("https://evil.example/oauth/authorize?x=1", undefined)).toBeUndefined();
    expect(acceptedNext("//evil.example/oauth/authorize?x=1", undefined)).toBeUndefined();
    expect(acceptedNext("/oauth/authorize?x=1\\@evil", undefined)).toBeUndefined();
  });
});
