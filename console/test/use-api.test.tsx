import { RegistryProvider } from "@effect/atom-react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { Schema } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError, useApi } from "../web/lib/api";
import { request } from "../web/lib/effect-runtime";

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

it.each([
  { registry: "default registry", wrapper: undefined },
  { registry: "RegistryProvider", wrapper: RegistryProvider },
])("uses the current fetch and aborts replaced reads with $registry", async ({ wrapper }) => {
  const first = Promise.withResolvers<Response>();
  const original = vi.fn((_path: string, _init: RequestInit) => first.promise);
  vi.stubGlobal("fetch", original);
  const { result, rerender, unmount } = renderHook(({ path }) => useApi<{ value: string }>(path), {
    initialProps: { path: "/v2/example" }, wrapper,
  });
  const firstSignal = original.mock.calls[0][1].signal;
  expect(firstSignal?.aborted).toBe(false);

  const pending = Promise.withResolvers<Response>();
  const replacement = vi.fn((_path: string, _init: RequestInit) => pending.promise)
    .mockImplementationOnce(() => Promise.resolve(Response.json({ value: "Current" })));
  vi.stubGlobal("fetch", replacement);
  await act(() => result.current.reload());
  expect(firstSignal?.aborted).toBe(true);
  expect(result.current.data?.value).toBe("Current");

  rerender({ path: "/v2/changed" });
  const [path, init] = replacement.mock.calls[1];
  expect(path).toBe("/console/v2/changed");
  expect(init.signal?.aborted).toBe(false);
  expect(result.current).toMatchObject({ data: { value: "Current" }, loading: true });
  unmount();
  expect(init.signal?.aborted).toBe(true);
});

it("decodes the response with a supplied schema and keeps ApiError compatibility", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockReturnValueOnce(Response.json({ count: "12" }))
    .mockReturnValueOnce(Response.json({ error: { message: "Denied", code: "forbidden" } }, {
      status: 403, headers: { "Retry-After": "7" },
    })));
  const data = await request("/console/v2/example", {}, Schema.Struct({ count: Schema.NumberFromString }));
  expect(data.value).toEqual({ count: 12 });
  const error = api("/v2/example");
  await expect(error).rejects.toBeInstanceOf(ApiError);
  await expect(error).rejects.toMatchObject({
    status: 403, message: "Denied", code: "forbidden", retryAfter: 7, retryAfterSeconds: 7, isForbidden: true,
  });
});
