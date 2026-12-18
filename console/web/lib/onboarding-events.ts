import {
  MAX_ONBOARDING_EVENTS, ONBOARDING_FLOW, ONBOARDING_OPTION, ONBOARDING_TARGET, ONBOARDING_TYPES,
} from "../../../v2/shared/onboarding-events";
import { api } from "./api";
import { GET_STARTED_FLOW, onboardingEventsEnabled, onboardingProgress, resetOnboardingProgressForTest } from "./onboarding-progress";

export { GET_STARTED_FLOW };

/** Use fixed IDs only. For a free-text answer the caller supplies its length. */
export type OnboardingEvent =
  | { type: "view"; screen: string; option?: string }
  | { type: "step_open"; step: string; option?: string }
  | { type: "step_done"; step: string; option?: string }
  | { type: "choice"; question: string; option: string }
  | { type: "text"; question: string; length: number; text?: never }
  | { type: "action"; action: string; option?: string; value?: number };

type Point = {
  flow: string;
  type: OnboardingEvent["type"];
  target: string;
  option?: string;
  value?: number;
  progress: number;
  ms: number;
};

let visit: string | undefined;
let started = 0;
let queue: Point[] = [];
let timer: number | undefined;
let stopped = false;

export function setOnboardingProgress(count: number, flow = GET_STARTED_FLOW): void {
  if (onboardingEventsEnabled() && typeof flow === "string" && ONBOARDING_FLOW.test(flow)
    && Number.isInteger(count) && count >= -1 && count <= 100) onboardingProgress.set(flow, count);
}

export function flushOnboardingEvents(): void {
  if (!queue.length) return;
  window.clearTimeout(timer);
  timer = undefined;
  const events = queue;
  queue = [];
  // Opt out of api()'s automatic retries during a deploy. A failed batch is lost.
  void api("/v2/onboarding/events", {
    method: "POST", body: { visit, events }, keepalive: true, manualRetry: true,
  }).catch(() => {});
}

/** A later return to Get started in this document starts a fresh visit. Keep the flow's progress. */
export function endOnboardingVisit() {
  flushOnboardingEvents();
  visit = undefined;
}

/**
 * The session is about to move to another team: send what this page queued, then record nothing more on it, so a
 * `leave` on the way out can't land on the new team.
 */
export function stopOnboardingEvents({ discard = false } = {}): void {
  // Another tab already replaced the cookie. These events still belong to the previous team.
  if (discard) {
    queue = [];
    window.clearTimeout(timer);
  }
  flushOnboardingEvents();
  stopped = true;
}

function visibilityChanged() {
  if (document.visibilityState === "hidden") flushOnboardingEvents();
}

/** Returns true once queued so the checklist only remembers reported steps. */
export function trackOnboarding(event: OnboardingEvent, flow = GET_STARTED_FLOW): boolean {
  if (stopped || !onboardingEventsEnabled()) return false;
  try {
    const { type } = event;
    const target = type === "view" ? event.screen : type === "action" ? event.action
      : type === "step_done" || type === "step_open" ? event.step : event.question;
    const option = type === "text" ? undefined : event.option;
    const value = type === "text" ? event.length : type === "action" ? event.value : undefined;
    if (!ONBOARDING_TYPES.includes(type) || typeof flow !== "string" || !ONBOARDING_FLOW.test(flow)
      || typeof target !== "string" || !ONBOARDING_TARGET.test(target)
      || (option !== undefined && (typeof option !== "string" || !ONBOARDING_OPTION.test(option)))
      || (value !== undefined && !Number.isFinite(value))) return false;

    const now = performance.now();
    if (!visit) {
      visit = Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => byte.toString(16).padStart(2, "0")).join("");
      started = now;
      window.addEventListener("pagehide", flushOnboardingEvents);
      document.addEventListener("visibilitychange", visibilityChanged);
    }
    queue.push({ flow, type, target, option, value, progress: onboardingProgress.get(flow) ?? -1, ms: Math.round(now - started) });
    if (queue.length >= MAX_ONBOARDING_EVENTS) flushOnboardingEvents();
    else timer ??= window.setTimeout(flushOnboardingEvents, 1000);
    return true;
  } catch {
    // Missing browser APIs must never interrupt setup.
    return false;
  }
}

/** Tests opt in for a fresh page load and reset without opting in at teardown. */
export function resetOnboardingEventsForTest(enabled = false) {
  resetOnboardingProgressForTest(enabled);
  window.clearTimeout(timer);
  window.removeEventListener("pagehide", flushOnboardingEvents);
  document.removeEventListener("visibilitychange", visibilityChanged);
  timer = undefined;
  visit = undefined;
  queue = [];
  stopped = false;
}
