import { useSyncExternalStore } from "react";
import { api, type Me } from "./api";
import { nudgeAccount } from "./mcp-nudge";
import { navigateHome } from "./router";

type Identity = Pick<Me, "accountId" | "tenantId">;
const key = (me: Identity) => `camelrun.preview:${nudgeAccount(me)}`;
const enabled = "new-console";
let identity: Identity;
// Snapshot for this document. Other tabs pick up a change on their next load.
let preference: string | null;
export const isPreview = () => preference === enabled;
const optedOut = () => preference === "off";
// <html data-preview> lets shared components take the new console's look in CSS (style.css's `preview:` variant).
const mark = () => document.documentElement.toggleAttribute("data-preview", isPreview());

// A failed write changes the snapshot in memory. Publish it with the router's move to Home.
function subscribe(update: () => void) {
  window.addEventListener("popstate", update);
  return () => window.removeEventListener("popstate", update);
}
export const usePreview = () => useSyncExternalStore(subscribe, isPreview);
export const usePreviewOptedOut = () => useSyncExternalStore(subscribe, optedOut);

function save(me: Identity, on: boolean) {
  const value = on ? enabled : "off";
  try {
    localStorage.setItem(key(me), value);
    return true;
  } catch {
    // A reload would lose the switch. Only in this case, open Home in this document.
    preference = value;
    mark();
    return false;
  }
}

export function setPreview(on: boolean) {
  // The session cookie may have changed in another tab. Never write for a stale identity.
  const me = identity;
  navigateHome(async () => {
    const current = await api<Me>("/v2/me").catch(() => undefined);
    if (!current || key(current) !== key(me) || current.tenantId !== me.tenantId) return true;
    return save(me, on);
  });
}

/** Once after sign-in. Never mount the requested page while a switch is leaving for Home. */
export function consumePreview(me: Identity, ready?: () => void) {
  identity = me;
  const value = new URLSearchParams(location.search).get("preview");
  if (value === "on" || value === "off") {
    navigateHome(() => save(me, value === "on"), ready);
    return;
  }
  try { preference = localStorage.getItem(key(me)); } catch { preference = null; }
  mark();
  ready?.();
}
