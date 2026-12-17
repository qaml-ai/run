import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api, useApi } from "../web/lib/api";

function Read() {
  const { data, error, reload } = useApi<{ value: string }>("/v2/example");
  return (
    <>
      <output>{data?.value}</output>
      {error && <p role="alert">{error.message}</p>}
      <button onClick={() => void reload()}>Reload</button>
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("uses the signed-in proxy for explicit v3 reads and retains the v2 default", async () => {
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({})));
  vi.stubGlobal("fetch", fetch);
  for (const path of ["/v3/people", "/v2/me", "/me"]) await api(path);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/console/v3/people", "/console/v2/me", "/console/v2/me"]);
});

it("sets data from a single read", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ value: "First result" })));
  render(<Read />);
  expect(await screen.findByText("First result")).toBe(screen.getByRole("status"));
});

it("sets error when the read fails", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: "Read failed" } }, { status: 503 })));
  render(<Read />);
  expect((await screen.findByRole("alert")).textContent).toBe("Read failed");
});

it("keeps newer data when an older read finishes after reload", async () => {
  const first = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json({ value: "Newer" }));
  vi.stubGlobal("fetch", fetch);
  render(<Read />);
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  expect(await screen.findByText("Newer")).toBe(screen.getByRole("status"));

  await act(async () => first.resolve(Response.json({ value: "Older" })));
  expect(screen.getByRole("status").textContent).toBe("Newer");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("retries a refused write with the same request and honors the legacy Retry-After header", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: { code: "agent_update_pending" } }, { status: 503, headers: { "Retry-After": "7" } }))
    .mockResolvedValueOnce(Response.json({ saved: true }));
  vi.stubGlobal("fetch", fetch);
  const result = api("/v2/settings", { method: "PATCH", body: { setup: "done" } });
  await vi.advanceTimersByTimeAsync(6999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual({ saved: true });
  expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
});

it("cancels an old DO retry on unmount and never sends it to the page's alert", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => Response.json({ error: { code: "do_update_pending" } }, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const { unmount } = render(<Read />);
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  unmount();
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("surfaces unrelated failures normally after an update", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ error: { code: "updating" } }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ error: { code: "team_change_pending", message: "Team is syncing" } }, { status: 503 })));
  render(<Read />);
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(screen.getByRole("alert").textContent).toBe("Team is syncing");
});
