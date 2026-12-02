import { useCallback, useRef } from "react";
import { flushSync } from "react-dom";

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

const smoothScroll = () => !(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);

/** Calls `then` once the collapsible panel `element` sits in (Advanced, opened just now) has grown to its full height. */
function whenOpened(element: HTMLElement, then: () => void, frames = 30) {
  const panel = element.closest<HTMLElement>('[data-slot="collapsible-content"]');
  if (!panel || frames === 0 || panel.offsetHeight >= panel.scrollHeight) return then();
  requestAnimationFrame(() => whenOpened(element, then, frames - 1));
}

/**
 * Scrolls an element into view once React has drawn it (the next frame) and any section it sits in has opened:
 * smoothly, or at once under reduced motion. Forms use it to show what they just opened (Definitions' Advanced) and what
 * stopped a submit (`revealFirstInvalid`). `then` runs on the element as soon as it's found.
 */
export function revealSoon(find: () => HTMLElement | null | undefined, block: ScrollLogicalPosition = "start", then?: (element: HTMLElement) => void) {
  requestAnimationFrame(() => {
    const element = find();
    if (!element) return;
    then?.(element);
    whenOpened(element, () => element.scrollIntoView?.({ block, behavior: smoothScroll() ? "smooth" : "auto" }));
  });
}

/**
 * After a submit that something stopped: the form's first invalid field (`aria-invalid="true"`, with its error beside it)
 * takes focus and scrolls to the middle of what scrolls, however far down it is, so nothing fails out of sight. With no
 * invalid field (the server refused it), the form's first alert scrolls into view instead.
 */
export function revealFirstInvalid(form: HTMLElement | null | undefined) {
  if (!form) return;
  revealSoon(
    () => form.querySelector<HTMLElement>('[aria-invalid="true"]') ?? form.querySelector<HTMLElement>('[role="alert"]'),
    "center",
    element => {
      if (element.getAttribute("aria-invalid") === "true") element.focus({ preventScroll: true });
    },
  );
}

/**
 * `revealFirstInvalid` for what the server refused, after an await: `mark` sets the state that marks the field (or shows
 * the alert) and is drawn at once, so the reveal finds it. A state set after an await is drawn on React's own schedule,
 * which can come after the next frame; the reveal would then look at the form as it was and leave focus on Save.
 */
export function revealRefusal(form: HTMLElement | null | undefined, mark: () => void) {
  flushSync(mark);
  revealFirstInvalid(form);
}
