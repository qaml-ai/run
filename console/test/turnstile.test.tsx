import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Turnstile } from "../web/components/turnstile";

afterEach(() => {
  cleanup();
  delete window.turnstile;
  document.documentElement.classList.remove("dark");
});

it.each([false, true])("matches the console theme and reserves space only for interaction or errors (quiet=%s)", async quiet => {
  let options: Record<string, unknown> = {};
  const remove = vi.fn();
  window.turnstile = { render: vi.fn((_element, value) => { options = value; return "test-widget"; }), remove };
  const onToken = vi.fn();
  const view = render(<Turnstile siteKey="test-only-site-key" action="signin" onToken={onToken} quiet={quiet} />);
  const wrapper = view.container.firstElementChild!;
  await act(async () => {});
  expect(options).toMatchObject({ action: "signin", theme: "light", size: "flexible", appearance: "interaction-only" });
  expect(wrapper.className).toBe("pointer-events-none absolute");
  act(() => (options["before-interactive-callback"] as () => void)());
  expect(wrapper.className).toBe("");
  act(() => (options.callback as (token: string) => void)("test-only-token"));
  expect(onToken).toHaveBeenLastCalledWith("test-only-token");
  act(() => (options["expired-callback"] as () => void)());
  expect(onToken).toHaveBeenLastCalledWith("");
  await act(async () => { document.documentElement.classList.add("dark"); });
  await waitFor(() => expect(options.theme).toBe("dark"));
  expect(remove).toHaveBeenCalledTimes(1);
  expect(wrapper.className).toBe("pointer-events-none absolute");
  act(() => (options["error-callback"] as () => void)());
  expect(wrapper.className).toBe("");
  const error = screen.getByRole("alert");
  expect(error.textContent).toMatch(/Verification failed/);
  expect(error.className).toBe(quiet ? "text-destructive text-center text-[13px]/5" : "text-sm text-destructive");
  view.unmount();
  expect(remove).toHaveBeenCalledWith("test-widget");
});
it("does not load a challenge when no site key is configured", () => {
  const onToken = vi.fn();
  const view = render(<Turnstile action="signup" onToken={onToken} />);
  expect(view.container.innerHTML).toBe("");
  expect(document.querySelector('script[src*="challenges.cloudflare.com"]')).toBeNull();
});
