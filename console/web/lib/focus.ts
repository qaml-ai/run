import { useCallback, useRef } from "react";

/**
 * Focus goes back to whatever opened a dialog or sheet when it closes, even when the opener was a menu item that's gone
 * by then (it goes to the menu's `…` button) or the dialog was opened from code rather than a Trigger.
 *
 * The last few elements focused outside a menu or list popup are remembered here. By the time a popup's ref sees it,
 * Base UI may already have moved focus inside, so the opener is the latest of them that isn't in the popup.
 */
const recent: HTMLElement[] = [];
const TRANSIENT = '[role="menu"], [role="listbox"], [data-slot="tooltip-content"], [data-slot="hover-card-content"]';

if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    event => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target === document.body || target.closest(TRANSIENT)) return;
      if (recent.at(-1) !== target) recent.push(target);
      if (recent.length > 8) recent.shift();
    },
    true,
  );
}

const usable = (element: HTMLElement | null): element is HTMLElement =>
  !!element && element.isConnected && element.getClientRects().length > 0 && !element.closest("[inert]");

/**
 * For a dialog's or sheet's popup: `ref` captures the opener as it mounts, `finalFocus` sends focus back to it (or, if
 * it has gone, lets Base UI choose).
 */
export function useReturnFocus() {
  const opener = useRef<HTMLElement | null>(null);
  const popup = useRef<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    // Base UI can hand the same popup to its ref again while it's open (focus has moved inside by then): keep the
    // opener captured when this popup first mounted.
    if (!node || node === popup.current) return;
    popup.current = node;
    const outside = (element: HTMLElement | null | undefined) =>
      element && element !== document.body && element.isConnected && !element.closest(TRANSIENT) && !node.contains(element) ? element : null;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Opened from a menu item (about to disappear), from code, or focus already inside: the latest focus outside it.
    opener.current = outside(active) ?? [...recent].reverse().find(element => outside(element)) ?? null;
  }, []);
  const finalFocus = useCallback(() => (usable(opener.current) ? opener.current : true), []);
  return { ref, finalFocus };
}
