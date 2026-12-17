import { useSyncExternalStore } from "react";
import { previewOffPath, redirectFor } from "./nav";
import { navigate } from "./router";

const key = "camelrun.preview";
const changed = "camelrun:preview";

function preference() {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export const isPreview = () => preference() === "new-console";
const optedOut = () => preference() === "off";

function savePreview(on: boolean) {
  try {
    localStorage.setItem(key, on ? "new-console" : "off");
  } catch {
    // Storage may be unavailable even when the console can load.
  }
  window.dispatchEvent(new CustomEvent(changed));
}

/** In-app switches know which console the current URL belongs to. Respect unsaved edits on the way out. */
export function setPreview(on: boolean) {
  const path = location.pathname.slice("/console/".length).replace(/\/+$/, "");
  const { search, hash } = location;
  const target = on
    ? redirectFor(path, search, hash, { preview: true }) ??
      (path.replace(/^agents(?=\/|$)/, "sessions") + search + hash)
    : previewOffPath(path, search) + hash;
  if (on === isPreview() || target === path + search + hash) savePreview(on);
  else navigate(target, { replace: true, onNavigate: () => savePreview(on) });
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
