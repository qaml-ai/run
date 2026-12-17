import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ONBOARDING_EVENTS, ONBOARDING_FLOW, ONBOARDING_OPTION, ONBOARDING_TARGET, ONBOARDING_VISIT } from "../../v2/shared/onboarding-events";
import {
  flushOnboardingEvents, GET_STARTED_FLOW, resetOnboardingEventsForTest, setOnboardingProgress, stopOnboardingEvents,
  trackOnboarding,
} from "../web/lib/onboarding-events";

const send = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ recorded: 1 }, { status: 202 }));
const batch = (index = 0) => JSON.parse(String(send.mock.calls[index][1].body));
const view = () => trackOnboarding({ type: "view", screen: "get_started", option: "home" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", send.mockClear());
});

afterEach(() => {
  resetOnboardingEventsForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("is off during tests until explicitly enabled", () => {
  view();
  flushOnboardingEvents();
  expect(send).not.toHaveBeenCalled();
});

describe("onboarding batches", () => {
  beforeEach(() => resetOnboardingEventsForTest(true));

  it("sends what was queued before a team switch, then records nothing more on the page", () => {
    view();
    stopOnboardingEvents();
    expect(send).toHaveBeenCalledTimes(1);
    expect(batch().events).toHaveLength(1);
    expect(trackOnboarding({ type: "action", action: "leave", option: "close" })).toBe(false);
    flushOnboardingEvents();
    vi.advanceTimersByTime(2000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("snapshots progress per flow and measures from the first event across batches", () => {
    setOnboardingProgress(1);
    vi.advanceTimersByTime(500);
    view();
    vi.advanceTimersByTime(250);
    setOnboardingProgress(2);
    trackOnboarding({ type: "step_open", step: "code", option: "next" });
    trackOnboarding({ type: "choice", question: "where_ai", option: "claude_code" }, "get_started_v2");
    vi.advanceTimersByTime(749);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(batch().visit).toMatch(/^[0-9a-f]{16}$/);
    expect(batch().visit).toMatch(ONBOARDING_VISIT);
    expect(batch().events).toEqual([
      { flow: GET_STARTED_FLOW, type: "view", target: "get_started", option: "home", progress: 1, ms: 0 },
      { flow: GET_STARTED_FLOW, type: "step_open", target: "code", option: "next", progress: 2, ms: 250 },
      { flow: "get_started_v2", type: "choice", target: "where_ai", option: "claude_code", progress: -1, ms: 250 },
    ]);
    view();
    flushOnboardingEvents();
    expect(batch(1).visit).toBe(batch().visit);
    expect(batch(1).events[0]).toMatchObject({ ms: 1000, progress: 2 });
    resetOnboardingEventsForTest(true);
    view();
    flushOnboardingEvents();
    expect(batch(2).visit).not.toBe(batch().visit);
    expect(batch(2).events[0]).toMatchObject({ ms: 0, progress: -1 });
  });

  it("sends full batches immediately, flushes on hiding and keeps the last write alive on pagehide", () => {
    for (let i = 0; i < 41; i++) view();
    expect(send).toHaveBeenCalledTimes(2);
    expect(batch().events).toHaveLength(MAX_ONBOARDING_EVENTS);
    expect(batch(1).events).toHaveLength(20);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(batch(2).events).toHaveLength(1);
    view();
    window.dispatchEvent(new Event("pagehide"));
    expect(send).toHaveBeenLastCalledWith("/console/v2/onboarding/events", expect.objectContaining({
      method: "POST", keepalive: true, credentials: "same-origin",
      headers: expect.objectContaining({ "X-Agent-Runtime-Console": "1" }),
    }));
    vi.advanceTimersByTime(5000);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("drops invalid IDs at the same boundaries as the Worker", () => {
    for (const id of ["", "bad id", "a@b", "BAD", "_x", "0", "a".repeat(33), "a".repeat(49)]) {
      trackOnboarding({ type: "view", screen: "screen" }, id);
      trackOnboarding({ type: "step_done", step: id });
      trackOnboarding({ type: "choice", question: "question", option: id });
    }
    trackOnboarding({ type: "action", action: "a".repeat(48), option: "0".repeat(48) }, "a".repeat(32));
    flushOnboardingEvents();
    expect(batch().events).toHaveLength(4);
    for (const { flow, target, option } of batch().events) {
      expect(flow).toMatch(ONBOARDING_FLOW);
      expect(target).toMatch(ONBOARDING_TARGET);
      if (option !== undefined) expect(option).toMatch(ONBOARDING_OPTION);
    }
  });

  it("sends only the length even if extra text fields reach the helper at runtime", () => {
    const event = { type: "text" as const, question: "goal", length: 7, text: "private", option: "private" };
    // @ts-expect-error The text is refused even when the event is passed as a variable.
    trackOnboarding(event);
    flushOnboardingEvents();
    expect(batch().events).toEqual([
      { flow: GET_STARTED_FLOW, type: "text", target: "goal", value: 7, ms: 0, progress: -1 },
    ]);
  });

  it("drops network and update errors without retrying or poisoning the next batch", async () => {
    send.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ error: { code: "updating" } }, { status: 503 }));
    for (let i = 0; i < 3; i++) {
      view();
      flushOnboardingEvents();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(send).toHaveBeenCalledTimes(i + 1);
      expect(batch(i).events).toHaveLength(1);
    }
  });
});
