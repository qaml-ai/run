import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useApi } from "../web/lib/api";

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
