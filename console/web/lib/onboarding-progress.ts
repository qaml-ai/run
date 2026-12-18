// The shell sets progress before the page's view and step-open effects run.
export const GET_STARTED_FLOW = "get_started_v2";
export const onboardingProgress = new Map<string, number>();
let testEnabled = false;

export function onboardingEventsEnabled() {
  return typeof window !== "undefined" && typeof document !== "undefined" && (import.meta.env.MODE !== "test" || testEnabled);
}

export function resetOnboardingProgressForTest(enabled: boolean) {
  testEnabled = enabled;
  onboardingProgress.clear();
}
