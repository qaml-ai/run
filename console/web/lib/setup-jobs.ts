import { onAgentIndexRead } from "./agent-index";
import { getRun } from "./client/runs";
import type { SessionRun } from "./client/types";
import { setOnboardingProgress, trackOnboarding } from "./onboarding-events";
import { isHelper, saveProgress, setupRuns, type Origin } from "./setup-runs";

export function recordHelper(id: string, demo: boolean) {
  const state = setupRuns();
  saveProgress({ ...state, helpers: [...state.helpers, id], demo: state.demo || demo });
}

/** Arrival precedes the paid request. A refused job still leaves a real agent in the account. */
export function arrived(session: string, origin: Origin) {
  const state = setupRuns();
  if (!isHelper(session) && !state.arrived) saveProgress({ ...state, chosen: true, arrived: origin });
}

/** Record the run when admitted, independently of the visible page or current card. */
export function watchJob(session: string, run: string, origin?: Origin) {
  if (origin) arrived(session, origin);
  const state = setupRuns();
  if (state.pending.some(job => job.run === run && job.session === session)) return;
  const job = origin && !isHelper(session) ? { session, run, first: true, origin } : { session, run };
  saveProgress({ ...state, pending: [...state.pending, job] });
}

export function settleJob(run: SessionRun) {
  const state = setupRuns();
  const job = state.pending.find(j => j.session === run.sessionId && j.run === run.id);
  if (!job || !["completed", "failed", "cancelled"].includes(run.status)) return false;
  const first = job.first && !isHelper(job.session);
  const success = first && run.status === "completed";
  if (first) {
    setOnboardingProgress(success || state.success ? 3 : 2);
    trackOnboarding({ type: "action", action: "first_run_finished", option: run.status });
  }
  saveProgress({ ...state, pending: state.pending.filter(j => j !== job),
    success: state.success ?? (success ? job : undefined) });
  return true;
}

// A visible card owns its settlement and credit notice. Once it leaves, follow the exact job
// on the shell's existing index cadence, including reads where the head didn't change.
const visible = new Set<string>();
export function followCard(id: string) {
  visible.add(id);
  return () => { visible.delete(id); };
}

export function resumeJobs(signal: AbortSignal, refresh: () => unknown) {
  if (signal.aborted) return;
  const pending = new Set<string>();
  async function check() {
    if (signal.aborted || document.visibilityState === "hidden") return;
    for (const job of setupRuns().pending) {
      if (signal.aborted || visible.has(job.session) || pending.has(job.run)) continue;
      pending.add(job.run);
      const run = await getRun(job, signal).catch(() => undefined);
      pending.delete(job.run);
      if (run && !signal.aborted && !visible.has(job.session) && settleJob(run)) void refresh();
    }
  }
  const unsubscribe = onAgentIndexRead(check);
  signal.addEventListener("abort", unsubscribe, { once: true });
  void check();
}
