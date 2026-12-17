import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  discardUnscopedSentRuns, readSentRuns, rememberSentRun, SentRunScope, sentRunScope, useSentRuns,
} from "@/pages/sessions/session/sent-runs";

const scope = sentRunScope({ tenantId: "team", accountId: "one" });
const colleague = sentRunScope({ tenantId: "team", accountId: "two" });
const elsewhere = sentRunScope({ tenantId: "other", accountId: "one" });
const key = (session: string) => `camelrun.sent-runs.v2:["team","one"]:${session}`;
const wrapper = ({ children }: { children: ReactNode }) => createElement(SentRunScope.Provider, { value: scope }, children);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("discards unscoped ids and isolates teammates, tenants and unsigned reads of a shared session", () => {
  localStorage.setItem("camelrun.sent-runs:shared", '["old"]');
  localStorage.setItem("camelrun.sent-runs:other", '["old"]');
  expect(readSentRuns(scope, "shared").size).toBe(0);
  rememberSentRun(scope, "shared", "mine");
  rememberSentRun(colleague, "shared", "theirs");
  rememberSentRun(elsewhere, "shared", "elsewhere");
  rememberSentRun(undefined, "shared", "unknown");
  discardUnscopedSentRuns();
  expect(localStorage.getItem("camelrun.sent-runs:shared")).toBeNull();
  expect(localStorage.getItem("camelrun.sent-runs:other")).toBeNull();
  expect([...readSentRuns(scope, "shared")]).toEqual(["mine"]);
  expect([...readSentRuns(colleague, "shared")]).toEqual(["theirs"]);
  expect([...readSentRuns(elsewhere, "shared")]).toEqual(["elsewhere"]);
  expect(readSentRuns(sentRunScope({ tenantId: "team" }), "shared").size).toBe(0);
});

it("loads and updates only this session, moving a repeated id to the front and keeping the newest 200", () => {
  const initial = Array.from({ length: 200 }, (_, i) => `run_${199 - i}`);
  localStorage.setItem(key("first"), JSON.stringify(initial));
  const { result, rerender } = renderHook(id => useSentRuns(id), { initialProps: "first", wrapper });
  expect([...result.current]).toEqual(initial);
  act(() => rememberSentRun(scope, "second", "another"));
  expect([...result.current]).toEqual(initial);
  act(() => rememberSentRun(scope, "first", "run_200"));
  act(() => rememberSentRun(scope, "first", "run_42"));
  const expected = ["run_42", "run_200", ...initial.filter(id => id !== "run_42" && id !== "run_0")];
  expect([...result.current]).toEqual(expected);
  expect(JSON.parse(localStorage.getItem(key("first"))!)).toEqual(expected);
  rerender("second");
  expect([...result.current]).toEqual(["another"]);
  expect(localStorage.getItem(key("second"))).toBe('["another"]');
});

it("keeps sent runs through a remount when storage reads and writes throw", () => {
  const blocked = () => { throw new DOMException("Storage blocked", "SecurityError"); };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  const { result, unmount } = renderHook(() => useSentRuns("private"), { wrapper });
  act(() => rememberSentRun(scope, "private", "one"));
  act(() => rememberSentRun(scope, "private", "two"));
  expect([...result.current]).toEqual(["two", "one"]);
  expect(readSentRuns(colleague, "private").size).toBe(0);
  expect(readSentRuns(elsewhere, "private").size).toBe(0);
  unmount();
  const reopened = renderHook(() => useSentRuns("private"), { wrapper });
  expect([...reopened.result.current]).toEqual(["two", "one"]);
});

it("shows a newly sent run even when storage refuses the write", () => {
  localStorage.setItem(key("full"), JSON.stringify(["old"]));
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });
  const { result } = renderHook(() => useSentRuns("full"), { wrapper });
  act(() => rememberSentRun(scope, "full", "new"));
  expect([...result.current]).toEqual(["new", "old"]);
  localStorage.removeItem(key("full"));
});
