import { useEffect, useEffectEvent, useState } from "react";
import { ApiError } from "@/lib/api";
import { listSessions } from "@/lib/client/sessions";
import type { Session } from "@/lib/client/types";
import { readGetStarted, type GetStartedState } from "@/lib/get-started";
import { PLAYGROUND_KEY } from "@/lib/onboarding";
import { arrived as recordArrival } from "@/lib/setup-jobs";
import { isHelper, type Origin } from "@/lib/setup-runs";

const WATCH_MS = 3_000;
export const WATCH_LIMIT = 30 * 60_000;
export type ArrivalWatch = Pick<NonNullable<GetStartedState["handoff"]>, "since" | "known" | "restartedAt" | "retryAt" | "agentId">;

/** Do not start the clock on page view. Pause without losing the deadline or a server backoff. */
export function useArrival(handoff: ArrivalWatch | undefined, origin: Origin,
  update: (change: Partial<ArrivalWatch>, found?: Session) => void, current = () => handoff) {
  const since = handoff?.since ?? 0;
  const arrived = handoff?.agentId;
  const started = handoff?.restartedAt ?? since;
  const end = started ? started + WATCH_LIMIT : 0;
  const [expired, setExpired] = useState(0);

  function restart() {
    const watch = current();
    if (!watch?.since || watch.agentId || Date.now() < (watch.restartedAt ?? watch.since) + WATCH_LIMIT) return;
    // Preserve the trigger snapshot and copy time, including the four-minute footer.
    update({ restartedAt: Date.now() });
  }
  const onFocus = useEffectEvent(restart);
  useEffect(() => {
    if (!since || arrived) return;
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [since, arrived]);

  useEffect(() => {
    if (!since || !started || arrived || Date.now() >= end) return;
    const controller = new AbortController();
    const { signal } = controller;
    let next = handoff?.retryAt ?? 0;
    let timer: number | undefined;
    let reading = false;
    const hidden = () => document.visibilityState === "hidden";
    function schedule() {
      clearTimeout(timer);
      if (hidden() || signal.aborted || reading || Math.max(next, Date.now()) >= end) return;
      timer = window.setTimeout(poll, Math.max(0, next - Date.now()));
    }
    async function poll() {
      if (signal.aborted || hidden() || Date.now() >= end) return;
      reading = true;
      const interval = Date.now() - started < 120_000 ? WATCH_MS : 10_000;
      next = Date.now() + interval;
      try {
        const { sessions } = await listSessions({ limit: 12, order: "recent" }, signal);
        const watch = current();
        if (signal.aborted || !watch || watch.since !== since || watch.agentId || Date.now() >= end || hidden()) return;
        const built = readGetStarted().starter?.built?.agentId;
        const found = sessions.filter(row => row.createdAt > since && !watch.known.includes(row.id)
          && !isHelper(row.id) && row.id !== built && row.key !== PLAYGROUND_KEY)
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (found) {
          recordArrival(found.id, origin);
          update({ agentId: found.id }, found);
          return;
        }
      } catch (error) {
        if (signal.aborted || current()?.since !== since) return;
        if (error instanceof ApiError && error.status === 429) {
          next = Date.now() + Math.max(interval, (error.retryAfter ?? 10) * 1000);
          update({ retryAt: next });
        }
      } finally {
        reading = false;
      }
      schedule();
    }
    const deadline = window.setTimeout(() => {
      controller.abort();
      setExpired(end);
    }, end - Date.now());
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      controller.abort();
      clearTimeout(deadline);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [since, started, end, arrived, origin]);
  return { expired: !!end && !arrived && (expired === end || Date.now() >= end), restart };
}
