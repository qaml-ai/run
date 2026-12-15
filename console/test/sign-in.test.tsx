import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("../web/components/auth-layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
import { consoleLoginUrl, signupSource } from "../web/lib/signup-source";
import { finishSignIn } from "../web/pages/password-sign-in";
import { SignIn, signInError } from "../web/pages/sign-in";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  history.replaceState(null, "", "/console/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const el of document.querySelectorAll('script[src^="https://freebuff.com/"]')) el.remove();
  delete (window as Window & { freebuff?: unknown }).freebuff;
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

  it("keeps a challenged sign-in available for a fresh submit during an update", async () => {
    const signIn = vi.fn()
      .mockResolvedValueOnce(json({ error: { code: "updating" } }, 503))
      .mockResolvedValueOnce(json({ ok: true }));
    vi.stubGlobal("fetch", async (path: string) => path === "/console/auth/methods"
      ? json({ password: true, turnstile_site_key: "test-site-key" }) : signIn());
    const onSignedIn = vi.fn();
    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "test-password" } });
    const button = screen.getByRole("button", { name: "Sign in with email" });
    fireEvent.click(button);
    expect((await screen.findByText(/Updating, back in a minute/)).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(signIn).toHaveBeenCalledTimes(1);
    fireEvent.click(button);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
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
    fireEvent.click(await screen.findByRole("button", { name: "Create an account" }));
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

      fireEvent.click(screen.getByRole("button", { name: "Create an account" }));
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

  it("forces a full document navigation after password sign-in when Freebuff is present, and keeps SPA transition without it", async () => {
    const withTag = document.createElement("script");
    withTag.src = "https://freebuff.com/freebuff-tag.v2.js?t=fbt_NmZ9ovRTQ2GKCERpFjZVLw";
    document.head.appendChild(withTag);
    const assign = vi.fn();
    vi.stubGlobal("location", Object.assign(new URL(document.URL), { assign }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/console/auth/methods") return json({ github: true, google: true, password: true, signup: true });
        if (path === "/console/auth/password") return json({ ok: true, tenant: "tnt_1" });
        return json({});
      }),
    );
    const onSignedIn = vi.fn();

    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct-horse-battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with email" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/console/"));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(onSignedIn).not.toHaveBeenCalled();

    cleanup();
    withTag.remove();
    assign.mockClear();
    onSignedIn.mockClear();

    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct-horse-battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with email" }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    expect(assign).not.toHaveBeenCalled();
  });

  it("forces a full document navigation after password sign-up when Freebuff is present, and keeps SPA transition without it", async () => {
    history.replaceState(null, "", "/console/signup");
    const withTag = document.createElement("script");
    withTag.src = "https://freebuff.com/freebuff-tag.v2.js?t=fbt_NmZ9ovRTQ2GKCERpFjZVLw";
    document.head.appendChild(withTag);
    const assign = vi.fn();
    vi.stubGlobal("location", Object.assign(new URL(document.URL), { assign }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/console/auth/methods") return json({ github: true, google: true, password: true, signup: true });
        if (path === "/console/auth/signup") return json({ ok: true, tenant: "tnt_new" }, 201);
        return json({});
      }),
    );
    const onSignedIn = vi.fn();

    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "supersecret123" } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/console/"));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(onSignedIn).not.toHaveBeenCalled();

    cleanup();
    withTag.remove();
    assign.mockClear();
    onSignedIn.mockClear();

    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada2@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "supersecret123" } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    expect(assign).not.toHaveBeenCalled();
  });

  it("forwards ?bfcid= to OAuth links and the email sign-up body, and never sends it on password sign-in", async () => {
    history.replaceState(null, "", "/console/?ref=ad&bfcid=bfc_1.ui-test.sig");
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === "/console/auth/methods") return json({ github: true, google: true, password: true, signup: true });
      if (path === "/console/auth/password") return json({ ok: true, tenant: "tnt_pw" });
      if (path === "/console/auth/signup") return json({ ok: true, tenant: "tnt_bf" }, 201);
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const onSignedIn = vi.fn();

    render(<SignIn onSignedIn={onSignedIn} />);

    const gh = await screen.findByRole("link", { name: /Continue with GitHub/ });
    const google = screen.getByRole("link", { name: /Continue with Google/ });
    expect(gh.getAttribute("href")).toBe("/console/auth/github?ref=ad&bfcid=bfc_1.ui-test.sig");
    expect(google.getAttribute("href")).toBe("/console/auth/google?ref=ad&bfcid=bfc_1.ui-test.sig");

    fireEvent.click(screen.getByRole("button", { name: "Create an account" }));
    expect(location.pathname).toBe("/console/signup");
    expect(location.search).toBe("?ref=ad&bfcid=bfc_1.ui-test.sig");
    expect(screen.getByRole("link", { name: /Continue with GitHub/ }).getAttribute("href"))
      .toBe("/console/auth/github?ref=ad&bfcid=bfc_1.ui-test.sig");
    expect(screen.getByRole("link", { name: /Continue with Google/ }).getAttribute("href"))
      .toBe("/console/auth/google?ref=ad&bfcid=bfc_1.ui-test.sig");

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "bfcid@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "supersecret123" } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    const signupCall = fetchMock.mock.calls.find(([p]) => p === "/console/auth/signup");
    expect(JSON.parse(String((signupCall![1] as RequestInit).body))).toEqual({
      email: "bfcid@example.com",
      password: "supersecret123",
      ref: "ad",
      bfcid: "bfc_1.ui-test.sig",
    });

    cleanup();
    history.replaceState(null, "", "/console/?ref=ad&bfcid=bfc_1.ui-test.sig");
    render(<SignIn onSignedIn={onSignedIn} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "existing@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "supersecret123" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with email" }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(2));
    const pwCall = fetchMock.mock.calls.find(([p]) => p === "/console/auth/password");
    expect(JSON.parse(String((pwCall![1] as RequestInit).body))).toEqual({
      email: "existing@example.com",
      password: "supersecret123",
    });
  });
});

it("oauth_only signup displays provider signup and preserves the existing password login form", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ github: true, google: true, password: true, signup: false, signup_mode: "oauth_only" })));
  render(<SignIn onSignedIn={() => {}} />);
  expect(await screen.findByRole("button", { name: "Sign in with email" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Create an account" }));
  expect(screen.getByText(/Create your account with GitHub or Google/)).toBeTruthy();
  expect(screen.queryByLabelText("Password")).toBeNull();
  expect(screen.getByRole("link", { name: /Continue with GitHub/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  expect(screen.getByRole("button", { name: "Sign in with email" })).toBeTruthy();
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

  it.each([
    ["producthunt", "", "Create your camelRun account"],
    ["ProductHunt", "", "Create your camelRun account"],
    ["producthunt", "&error=access_denied", "Sign in to camelRun"],
    ["producthunt", "&next=%2Foauth%2Fauthorize%3Fclient_id%3Dcodex", "Sign in to camelRun"],
  ])("chooses the initial mode for ?ref=%s%s", async (ref, query, heading) => {
    history.replaceState(null, "", `/console/?ref=${ref}${query}`);
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);

    await screen.findByLabelText("Password");
    expect(screen.getByRole("heading", { level: 1, name: heading })).toBeTruthy();
  });

  it("shows the loading skeleton while sign-up options are pending", async () => {
    history.replaceState(null, "", "/console/signup");
    let resolveMethods!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { resolveMethods = resolve; });
    vi.stubGlobal("fetch", vi.fn(() => pending));
    const { container } = render(<SignIn onSignedIn={() => {}} />);

    const loading = container.querySelector('[aria-busy="true"]');
    expect(loading?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(9);
    expect(screen.queryByText("Create your account with GitHub or Google.")).toBeNull();
    await act(async () => { resolveMethods(json({ github: true, signup: false, signup_mode: "oauth_only" })); });
    expect(screen.getByText("Create your account with GitHub or Google.")).toBeTruthy();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("retries a failed sign-in options request and shows the form", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ error: "Temporarily unavailable." }, 503))
      .mockResolvedValueOnce(json({ password: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<SignIn onSignedIn={() => {}} />);

    expect(await screen.findByText("Could not load sign-in options")).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Password")).toBeTruthy();
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(["/console/auth/methods", "/console/auth/methods"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows a heading and a subtitle for each mode", async () => {
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);
    const signupButton = await screen.findByRole("button", { name: "Create an account" });

    expect(screen.getByRole("heading", { level: 1, name: "Sign in to camelRun" })).toBeTruthy();
    expect(screen.getByText("Sign in or create an account to host AI agents that remember.")).toBeTruthy();
    expect(screen.getByText(/^New to camelRun\?/)).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "camelRun" })).toBeNull();

    fireEvent.click(signupButton);

    expect(screen.getByRole("heading", { level: 1, name: "Create your camelRun account" })).toBeTruthy();
    expect(screen.getByText("Host AI agents that remember, and run them from your code.")).toBeTruthy();
    expect(screen.getByText(/^Have an account\?/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "camelRun" })).toBeNull();
  });

  it("offers a fresh sign-in at the original destination after an update during OAuth", async () => {
    history.replaceState(null, "", "/console/sign-in?error=updating&next=%2Fconsole%2Fmodels");
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);
    const link = await screen.findByRole("link", { name: /Continue with GitHub/ });
    expect(link.getAttribute("href")).toContain("next=%2Fconsole%2Fmodels");
    expect(screen.getByRole("status").textContent).toContain("Updating, back in a minute");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders a cancellation sentence for access_denied", async () => {
    history.replaceState(null, "", "/console/?error=access_denied");
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);

    expect(await screen.findByText("Sign-in was cancelled. Try again, or sign in with email.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("access_denied");
  });

  it("states the starter and runtime credits included with a new account", async () => {
    stubSignInMethods();
    render(<SignIn onSignedIn={() => {}} />);

    const credit = "New accounts include $1 starter credit, plus $5 for running time (100 hours) with your own model key. No card needed.";
    const line = await screen.findByText((_, node) => node?.tagName === "P" && node.textContent === credit);
    expect(Array.from(line.querySelectorAll(".font-mono"), span => span.textContent)).toEqual(["$1", "$5"]);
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
    fireEvent.click(await screen.findByRole("button", { name: "Create an account" }));

    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Create account" });
    expect(button.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "abc" } });
    fireEvent.click(button);

    expect(screen.getByText("Use a password of at least 8 characters.")).toBeTruthy();
    expect(fetchMock.mock.calls.map(([path]) => path)).not.toContain("/console/auth/signup");
  });

  it("keeps Create account enabled and posts only after Turnstile supplies a token", async () => {
    history.replaceState(null, "", "/console/signup");
    let options: Record<string, unknown> = {};
    vi.stubGlobal("turnstile", {
      render: (_element: HTMLElement, value: Record<string, unknown>) => { options = value; return "signup-widget"; },
      remove: vi.fn(),
    });
    const fetchMock = vi.fn(async (path: string, _init?: RequestInit) => path === "/console/auth/methods"
      ? json({ password: true, signup: true, turnstile_site_key: "test-site-key" })
      : json({ ok: true }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const onSignedIn = vi.fn();
    render(<SignIn onSignedIn={onSignedIn} />);

    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "test-password" } });
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Create account" });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(screen.getByText("Still checking verification. Wait a second and try again.")).toBeTruthy();
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(["/console/auth/methods"]);

    await waitFor(() => expect(options.action).toBe("signup"));
    act(() => (options.callback as (token: string) => void)("test-token"));
    fireEvent.click(button);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    const signup = fetchMock.mock.calls.find(([path]) => path === "/console/auth/signup");
    expect(JSON.parse(String(signup?.[1]?.body)).turnstileToken).toBe("test-token");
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

describe("finishSignIn", () => {
  it("keeps SPA navigation when no Freebuff tag or next path is present, and forces a full reload otherwise", () => {
    history.replaceState(null, "", "/console/sign-in");
    const assign = vi.fn();
    vi.stubGlobal("location", Object.assign(new URL(document.URL), { assign }));

    const onSignedIn = vi.fn();
    finishSignIn(undefined, onSignedIn);
    expect(assign).not.toHaveBeenCalled();
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(new URL(document.URL).pathname).toBe("/console/");

    onSignedIn.mockClear();
    const script = document.createElement("script");
    script.async = true;
    script.src = "https://freebuff.com/freebuff-tag.v2.js?t=fbt_NmZ9ovRTQ2GKCERpFjZVLw";
    document.head.appendChild(script);
    try {
      finishSignIn(undefined, onSignedIn);
      expect(assign).toHaveBeenCalledWith("/console/");
      expect(onSignedIn).not.toHaveBeenCalled();
    } finally {
      script.remove();
    }

    assign.mockClear();
    (window as Window & { freebuff?: unknown }).freebuff = () => {};
    try {
      finishSignIn(undefined, onSignedIn);
      expect(assign).toHaveBeenCalledWith("/console/");
      expect(onSignedIn).not.toHaveBeenCalled();
    } finally {
      delete (window as Window & { freebuff?: unknown }).freebuff;
    }

    assign.mockClear();
    finishSignIn("/console/agents", onSignedIn);
    expect(assign).toHaveBeenCalledWith("/console/agents");
    expect(onSignedIn).not.toHaveBeenCalled();
  });
});

describe("signupSource and consoleLoginUrl (bfcid)", () => {
  it("extracts bfcid from search and forwards it into OAuth URLs", () => {
    expect(signupSource("?ref=ad&bfcid=bfc_1.test.sig", "https://camelai.com/run", "https://run.camelai.com")).toEqual({
      ref: "ad",
      from: "camelai.com",
      bfcid: "bfc_1.test.sig",
    });
    expect(signupSource("?bfcid=bfc_1.a%2Fb%2Bc%3D", "", "https://run.camelai.com")).toEqual({
      bfcid: "bfc_1.a/b+c=",
    });
    expect(signupSource("", "", "https://run.camelai.com")).toEqual({});
    expect(consoleLoginUrl("github", "/console/agents", { ref: "ad", bfcid: "bfc_1.a/b+c=" }))
      .toBe("/console/auth/github?next=%2Fconsole%2Fagents&ref=ad&bfcid=bfc_1.a%2Fb%2Bc%3D");
    expect(consoleLoginUrl("google", undefined, { bfcid: "bfc_1.test.sig" }))
      .toBe("/console/auth/google?bfcid=bfc_1.test.sig");
  });
});
