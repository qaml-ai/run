import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { rememberSentRun, useSentRuns } from "@/pages/sessions/session/sent-runs";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const id of ["first", "second"]) localStorage.removeItem(`camelrun.sent-runs:${id}`);
});

it("loads and updates only this session, moving a repeated id to the front and keeping the newest 200", () => {
  const initial = Array.from({ length: 200 }, (_, i) => `run_${199 - i}`);
  localStorage.setItem("camelrun.sent-runs:first", JSON.stringify(initial));
  const { result, rerender } = renderHook(id => useSentRuns(id), { initialProps: "first" });
  expect([...result.current]).toEqual(initial);
  act(() => rememberSentRun("second", "another"));
  expect([...result.current]).toEqual(initial);
  act(() => rememberSentRun("first", "run_200"));
  act(() => rememberSentRun("first", "run_42"));
  const expected = ["run_42", "run_200", ...initial.filter(id => id !== "run_42" && id !== "run_0")];
  expect([...result.current]).toEqual(expected);
  expect(JSON.parse(localStorage.getItem("camelrun.sent-runs:first")!)).toEqual(expected);
  rerender("second");
  expect([...result.current]).toEqual(["another"]);
  expect(localStorage.getItem("camelrun.sent-runs:second")).toBe('["another"]');
});

it("keeps sent runs through a remount when storage reads and writes throw", () => {
  const blocked = () => { throw new DOMException("Storage blocked", "SecurityError"); };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  const { result, unmount } = renderHook(() => useSentRuns("private"));
  act(() => rememberSentRun("private", "one"));
  act(() => rememberSentRun("private", "two"));
  expect([...result.current]).toEqual(["two", "one"]);
  unmount();
  const reopened = renderHook(() => useSentRuns("private"));
  expect([...reopened.result.current]).toEqual(["two", "one"]);
});

it("shows a newly sent run even when storage refuses the write", () => {
  localStorage.setItem("camelrun.sent-runs:full", JSON.stringify(["old"]));
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });
  const { result } = renderHook(() => useSentRuns("full"));
  act(() => rememberSentRun("full", "new"));
  expect([...result.current]).toEqual(["new", "old"]);
  localStorage.removeItem("camelrun.sent-runs:full");
});
