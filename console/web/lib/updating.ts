import { useSyncExternalStore } from "react";
import { isUpdatingCode, updateRetrySeconds } from "../../../v2/shared/updating";

const listeners = new Set<() => void>();
const manual = new Set<() => void>();
const pending = new Set<{ signal?: AbortSignal | null }>();
const notify = () => listeners.forEach(listener => listener());
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUpdateStatus() {
  return useSyncExternalStore(subscribe, () => manual.size ? "manual" : pending.size ? "updating" : undefined);
}

export function retryUpdates() {
  manual.forEach(resume => resume());
  notify();
}

export function waitingForUpdate(signal: AbortSignal) {
  for (const request of pending) if (request.signal === signal) return true;
  return false;
}

function wait(ms: number | undefined, signal?: AbortSignal | null) {
  return new Promise<void>(resolve => {
    const timer = ms === undefined ? undefined : setTimeout(resume, ms);
    function resume() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", resume);
      manual.delete(resume);
      resolve();
    }
    if (ms === undefined) {
      manual.add(resume);
      notify();
    }
    signal?.addEventListener("abort", resume, { once: true });
  });
}

// Keep the caller pending, including a form submission, so pages never see a temporary rollout as an error.
// Only an explicit updating 503 can replay a request. Network failures and other 503s pass through as usual.
export async function withUpdateRetry(send: () => Promise<Response>, signal?: AbortSignal | null, caller = signal): Promise<Response> {
  // Polls identify their own pending request even if the fetch also has an account-wide abort signal.
  const request = { signal: caller };
  let deadline: number | undefined;
  try {
    for (;;) {
      const response = await send();
      if (response.status !== 503) return response;
      const body = await response.clone().json().catch(() => null);
      const code = body?.error?.code ?? body?.code;
      if (!isUpdatingCode(code, body?.error?.message ?? body?.message)) return response;

      if (deadline === undefined) {
        deadline = Date.now() + 120_000;
        pending.add(request);
        notify();
      }
      const seconds = Number(body?.error?.retryAfterSeconds ?? body?.retryAfterSeconds ?? response.headers.get("Retry-After"));
      const delay = updateRetrySeconds(seconds) * 1000;
      const remaining = deadline - Date.now();
      signal?.throwIfAborted();
      if (remaining > 0) await wait(Math.min(delay, remaining), signal);
      signal?.throwIfAborted();
      if (Date.now() >= deadline) await wait(undefined, signal);
      signal?.throwIfAborted();
    }
  } finally {
    if (pending.delete(request)) notify();
  }
}
