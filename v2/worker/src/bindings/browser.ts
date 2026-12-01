/**
 * Every use of the `BROWSER` binding (Cloudflare Browser Run) is here, and it is one method: `quickAction(action,
 * payload)`, answering a `Response` (JSON `{success, result, meta}`, or image bytes for `screenshot`) with the browser
 * time in `X-Browser-Ms-Used`. `payload.browser: "kitesurf"` selects Kitesurf; leaving it out selects Chromium.
 *
 * That is the whole contract a stand-in has to meet: the self-host shim (`v2/self-host/shims.ts`, `BrowserShim`)
 * implements it over CDP. Nothing else in the Worker touches `env.BROWSER`.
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
