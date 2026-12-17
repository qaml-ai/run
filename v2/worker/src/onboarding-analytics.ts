// The console's Get started events (POST /v2/onboarding/events): fixed ids and numbers only, one `onboarding_event`
// point each in camelrun_runs_prod. Only the API script imports this file: Zod stays out of the TenantDO script.
import * as z from "zod";
import {
  MAX_ONBOARDING_EVENTS, ONBOARDING_FLOW, ONBOARDING_OPTION, ONBOARDING_TARGET, ONBOARDING_TYPES, ONBOARDING_VISIT,
} from "../../shared/onboarding-events.ts";
import { recordCamelRunAnalytics, type AnalyticsTarget } from "./analytics.ts";
import { ageSinceSignup } from "./funnel-analytics.ts";
import { lazy } from "./lib/lazy.ts";
import { apiError } from "./lib/reliable.ts";
import type { AuthContext } from "./types.ts";

const onboardingEvent = lazy(() => z.object({
  flow: z.string().regex(ONBOARDING_FLOW),
  type: z.enum(ONBOARDING_TYPES),
  target: z.string().regex(ONBOARDING_TARGET),
  option: z.string().regex(ONBOARDING_OPTION).optional(),
  value: z.number().finite().optional(),
  progress: z.int().min(-1).max(100).optional(),
  ms: z.number().finite().optional(),
}).refine(event => event.type !== "text" || event.option === undefined, { path: ["option"] }));

/** Validate the whole batch before writing any points. Never echo a rejected value in an error. */
export function parseOnboardingEvents({ visit, events }: Record<string, unknown>) {
  if (typeof visit !== "string" || !ONBOARDING_VISIT.test(visit)) throw apiError("invalid_request", "Invalid visit");
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_ONBOARDING_EVENTS) {
    throw apiError("invalid_request", `events must contain 1 to ${MAX_ONBOARDING_EVENTS} entries`);
  }
  return {
    visit,
    events: events.map((event, i) => {
      const parsed = onboardingEvent().safeParse(event);
      if (!parsed.success) {
        const field = parsed.error.issues[0].path[0];
        throw apiError("invalid_request", `Invalid events[${i}]${field ? "." + String(field) : ""}`);
      }
      return parsed.data;
    }),
  };
}

export function recordOnboardingEvents(
  env: AnalyticsTarget,
  auth: Pick<AuthContext, "tenantId" | "accountId">,
  { visit, events }: ReturnType<typeof parseOnboardingEvents>,
  createdAt?: number,
): void {
  const durationMs = ageSinceSignup(Date.now(), createdAt);
  for (const [index, { flow, type, target, option, value = 0, ms = 0, progress = -1 }] of events.entries()) {
    recordCamelRunAnalytics(env, {
      event: "onboarding_event",
      tenantId: auth.tenantId,
      agentId: auth.accountId ?? "",
      runId: visit,
      status: type,
      model: target,
      errorCode: option ?? "",
      definitionSlug: flow,
      durationMs,
      // A batch shares visit, event and millisecond: the pipeline fallback's dedupe key needs one per event.
      eventId: `${visit}:${Math.round(ms)}:${index}`,
      phaseMs: [Math.round(Math.min(1_000_000, Math.max(0, value))), Math.min(7 * 86_400_000, Math.max(0, ms)), progress],
    });
  }
}
