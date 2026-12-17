import { useSyncExternalStore } from "react";

const key = "camelrun.preview";
const changed = "camelrun:preview";

export function isPreview(): boolean {
  try {
    return localStorage.getItem(key) === "new-console";
  } catch {
    return false;
  }
}

export function setPreview(on: boolean) {
  try {
    if (on) localStorage.setItem(key, "new-console");
    else localStorage.removeItem(key);
  } catch {
    // Storage may be unavailable even when the console can load.
  }
  window.dispatchEvent(new CustomEvent(changed));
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

export function consumePreview() {
  const query = new URLSearchParams(location.search);
  const value = query.get("preview");
  if (value !== "on" && value !== "off") return;
  setPreview(value === "on");
  query.delete("preview");
  history.replaceState(history.state, "", location.pathname + (query.size ? "?" + query : "") + location.hash);
}
