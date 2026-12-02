/**
 * Every use of the `BROWSER` binding (Cloudflare Browser Run) is here: `quickAction(action, payload)`, answering a
 * `Response` (JSON `{success, result, meta}`, or image bytes for `screenshot`) with the browser time in
 * `X-Browser-Ms-Used` (`payload.browser: "kitesurf"` selects Kitesurf; leaving it out selects Chromium), and the
 * Chromium session methods below (`browserRunSessions`).
 *
 * That is the whole contract a stand-in has to meet: the self-host shim (`v2/self-host/shims.ts`, `BrowserShim`)
 * implements all of it over CDP. Nothing else in the Worker touches `env.BROWSER`.
 */
import { ApiError } from "../types.ts";
import type { QuickActionName } from "../lib/cdp.ts";

export type { QuickActionName };

/** The subset of the Browser Run binding camelRun uses. */
export interface BrowserBinding {
  quickAction(action: QuickActionName, payload: Record<string, unknown>): Promise<Response>;
}

export async function browserRunQuickAction(
  env: { BROWSER?: unknown },
  action: QuickActionName,
  payload: Record<string, unknown>,
): Promise<Response> {
  const binding = env.BROWSER as Partial<BrowserBinding> | undefined;
  if (!binding || typeof binding.quickAction !== "function") {
    // A guard, not a branch: the Worker is configured with BROWSER bound (Browser Run, or the self-host shim).
    throw new ApiError(503, "browser_not_configured", "browser_not_configured: this deployment has no BROWSER binding (bind Cloudflare Browser Run, or the self-host BrowserShim in v2/self-host)");
  }
  return binding.quickAction(action, payload);
}

/**
 * Browser Run sessions through the same binding (Chromium; documented at
 * https://developers.cloudflare.com/browser-run/reference/browser-binding-api/): `acquire` a session with a keep-alive,
 * `connectSession` for a session-pinned WebSocket, `closeSession`, and `getSession` for the start and end times Browser
 * Run records (a session's bill, made at its close on camelRun's measured time, is reconciled against them). The
 * self-host BrowserShim implements them as browser contexts on the operator's Chrome. A binding without these methods
 * answers `browser_sessions_unsupported`, never a stateless stand-in.
 */
export interface BrowserSessionBinding {
  acquire(options?: { keepAlive?: number }): Promise<{ sessionId: string }>;
  connectSession(sessionId: string, options?: { targetId?: string }): Promise<{ sessionId: string; webSocket: { fetch(input: string, init?: RequestInit): Promise<Response> } }>;
  closeSession(sessionId: string): Promise<unknown>;
  getSession(sessionId: string): Promise<{ sessionId: string; startTime?: number; endTime?: number; closeReasonText?: string } | null>;
  /** Recent active and closed sessions (a closed session's start and end times). */
  history?(options?: { limit?: number }): Promise<Array<{ sessionId: string; startTime?: number; endTime?: number }>>;
}

export function browserRunSessions(env: { BROWSER?: unknown }): BrowserSessionBinding {
  const b = env.BROWSER as Partial<BrowserSessionBinding> | undefined;
  if (!b || typeof b.acquire !== "function" || typeof b.connectSession !== "function" || typeof b.closeSession !== "function") {
    throw new ApiError(
      503,
      "browser_sessions_unsupported",
      "browser_sessions_unsupported: this deployment's BROWSER binding has no session methods (acquire, connectSession, closeSession); interactive browser sessions need Cloudflare Browser Run or a cdp provider record",
    );
  }
  return b as BrowserSessionBinding;
}
