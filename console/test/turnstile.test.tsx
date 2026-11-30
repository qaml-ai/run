import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Turnstile } from "../web/components/turnstile";

afterEach(() => { cleanup(); delete window.turnstile; });
it("renders a challenge with the right action and clears consumed or expired tokens", async () => {
  let options: Record<string, unknown> = {};
  const remove = vi.fn();
  window.turnstile = { render: vi.fn((_element, value) => { options = value; return "test-widget"; }), remove };
  const onToken = vi.fn();
  const view = render(<Turnstile siteKey="test-only-site-key" action="signin" onToken={onToken} />);
  await act(async () => {});
  expect(options.action).toBe("signin");
  act(() => (options.callback as (token: string) => void)("test-only-token"));
  expect(onToken).toHaveBeenLastCalledWith("test-only-token");
  act(() => (options["expired-callback"] as () => void)());
  expect(onToken).toHaveBeenLastCalledWith("");
  act(() => (options["error-callback"] as () => void)());
  expect(screen.getByRole("alert").textContent).toMatch(/Verification failed/);
  view.unmount();
  expect(remove).toHaveBeenCalledWith("test-widget");
});
it("does not load a challenge when no site key is configured", () => {
  const onToken = vi.fn();
  const view = render(<Turnstile action="signup" onToken={onToken} />);
  expect(view.container.innerHTML).toBe("");
  expect(document.querySelector('script[src*="challenges.cloudflare.com"]')).toBeNull();
});
