import { useSyncExternalStore } from "react";
import type { Me } from "./api";
import { nudgeAccount } from "./mcp-nudge";
import { previewOffPath, redirectFor } from "./nav";
import { navigate } from "./router";

const changed = "camelrun:preview";
const enabled = "new-console";
let key: string;
let tabKey: string;
let returnKey: string;
// The mounted console only reads this snapshot. Another tab's storage writes take effect on reload.
let preference: string | null = null;
export const isPreview = () => preference === enabled;
const optedOut = () => preference === "off";

function returnUrl(current: string): string | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(returnKey) ?? "null");
    if (saved?.to === current && typeof saved.from === "string") return saved.from;
  } catch {
    // Fall back to the usual redirects if the tab has no usable saved URL.
  }
}

function transition(on: boolean, search: string, persist: boolean) {
  const path = location.pathname.slice("/console/".length).replace(/\/+$/, "");
  const { hash } = location;
  const current = path + search + hash;
  const switching = on !== isPreview();
  let target = current;
  if (on) {
    const saved = switching ? returnUrl(current) : undefined;
    const translated = redirectFor(path, search, hash, { preview: true });
    const section = switching ? path.replace(/^agents(?=\/|$)/, "sessions") : path;
    target = saved ?? translated ?? section + search + hash;
  } else if (switching || (path === "usage" && new URLSearchParams(search).has("range"))) {
    target = previewOffPath(path, search) + hash;
  }

  // Commit the URL and mode together, only after any unsaved-edits guard accepts the move.
  function finish() {
    preference = on ? enabled : "off";
    if (persist) {
      try {
        localStorage.setItem(key, preference);
      } catch {
        // The snapshot is authoritative even when writes are blocked.
      }
    }
    try {
      sessionStorage.setItem(tabKey, preference);
      if (switching && !on) sessionStorage.setItem(returnKey, JSON.stringify({ from: current, to: target }));
      else if (switching) sessionStorage.removeItem(returnKey);
    } catch {
      // Switching still works without a saved return URL.
    }
    window.dispatchEvent(new CustomEvent(changed));
  }
  navigate(target, { replace: true, onNavigate: finish });
}

export function setPreview(on: boolean) {
  if (on !== isPreview()) transition(on, location.search, true);
}

function subscribe(update: () => void) {
  window.addEventListener(changed, update);
  return () => window.removeEventListener(changed, update);
}

export const usePreview = () => useSyncExternalStore(subscribe, isPreview);
export const usePreviewOptedOut = () => useSyncExternalStore(subscribe, optedOut);

/** Once per signed-in load, before mounting a page. Only this tab knows which mode its URL came from. */
export function consumePreview(me: Pick<Me, "accountId" | "tenantId">) {
  const account = nudgeAccount(me);
  key = `camelrun.preview:${account}`;
  tabKey = `${key}:${me.tenantId}`;
  returnKey = `camelrun.preview.return:${account}:${me.tenantId}`;
  const query = new URLSearchParams(location.search);
  const value = query.get("preview");
  let stored = null;
  let previous = null;
  try { stored = localStorage.getItem(key); } catch { /* Private browsing. */ }
  try { previous = sessionStorage.getItem(tabKey); } catch { /* No tab history. */ }
  preference = previous ?? stored;
  if (value === "on" || value === "off") {
    // On a first visit, a shared preview URL has no previous mode to disambiguate /agents.
    if (!preference && value === "on") preference = enabled;
    query.delete("preview");
    transition(value === "on", query.size ? "?" + query : "", true);
  } else if (stored && previous && stored !== previous) {
    transition(stored === enabled, location.search, false);
  } else {
    preference = stored;
    try { sessionStorage.setItem(tabKey, preference ?? "off"); } catch { /* No tab history. */ }
  }
}
