import { useSyncExternalStore } from "react";
import { previewOffPath, redirectFor } from "./nav";
import { navigate } from "./router";

const key = "camelrun.preview";
const changed = "camelrun:preview";
const returnKey = "camelrun.preview.return";
const currentUrl = () => location.pathname.slice("/console/".length) + location.search + location.hash;

function preference() {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export const isPreview = () => preference() === "new-console";
const optedOut = () => preference() === "off";

function returnUrl(current: string): string | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(returnKey) ?? "null");
    if (saved?.to === current && typeof saved.from === "string") return saved.from;
  } catch {
    // Fall back to the usual redirects if the tab has no usable saved URL.
  }
}

function savePreview(on: boolean, from?: string) {
  try {
    if (from !== undefined) sessionStorage.setItem(returnKey, JSON.stringify({ from, to: currentUrl() }));
    else sessionStorage.removeItem(returnKey);
  } catch {
    // Switching still works when session storage is blocked.
  }
  try {
    localStorage.setItem(key, on ? "new-console" : "off");
  } catch {
    // Storage may be unavailable even when the console can load.
  }
  window.dispatchEvent(new CustomEvent(changed));
}

/** In-app switches know which console the current URL belongs to. Respect unsaved edits on the way out. */
export function setPreview(on: boolean) {
  if (on === isPreview()) return;
  const current = currentUrl();
  const path = location.pathname.slice("/console/".length).replace(/\/+$/, "");
  const { search, hash } = location;
  const target = on
    ? returnUrl(current) ?? redirectFor(path, search, hash, { preview: true }) ??
      (path.replace(/^agents(?=\/|$)/, "sessions") + search + hash)
    : previewOffPath(path, search) + hash;
  // Don't save or consume a return URL if an unsaved-edits guard cancels the switch.
  const finish = () => savePreview(on, on ? undefined : current);
  if (target === current) finish();
  else navigate(target, { replace: true, onNavigate: finish });
}

function subscribe(update: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) update();
  };
  window.addEventListener(changed, update);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changed, update);
    window.removeEventListener("storage", storage);
  };
}

export const usePreview = () => useSyncExternalStore(subscribe, isPreview);
export const usePreviewOptedOut = () => useSyncExternalStore(subscribe, optedOut);

export function consumePreview() {
  const query = new URLSearchParams(location.search);
  const value = query.get("preview");
  if (value !== "on" && value !== "off") return;
  savePreview(value === "on");
  query.delete("preview");
  history.replaceState(history.state, "", location.pathname + (query.size ? "?" + query : "") + location.hash);
}
