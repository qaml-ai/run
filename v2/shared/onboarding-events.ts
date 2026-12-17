// Shared by the console and POST /v2/onboarding/events. Only send fixed IDs, never user input.
export const ONBOARDING_VISIT = /^[a-z0-9]{8,32}$/;
export const ONBOARDING_FLOW = /^[a-z][a-z0-9_]{0,31}$/;
export const ONBOARDING_TARGET = /^[a-z][a-z0-9_]{0,47}$/;
export const ONBOARDING_OPTION = /^[a-z0-9][a-z0-9_]{0,47}$/;
export const ONBOARDING_TYPES = ["view", "step_open", "step_done", "choice", "text", "action"] as const;
export const MAX_ONBOARDING_EVENTS = 20;
