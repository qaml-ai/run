import { useEffect, useRef, useState, type AnchorHTMLAttributes, type MouseEvent } from "react";

/** Paths are relative to /console/, e.g. "agents/agt_abc". */
const BASE = "/console/";
const current = () => (location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length).replace(/\/+$/, "") : "");
const here = () => location.pathname + location.search + location.hash;

// ---- Leaving a page with unsaved changes ---------------------------------------------------------------------------
// A page with unsaved edits registers a guard (`useNavigationGuard`). While one blocks a destination, `navigate` (every
// `Link`, every in-app move) and the browser's Back and Forward ask first through `NavigationPrompt`, and closing or
// reloading the tab gets the browser's own "Leave site?" question.

/** What the prompt says. */
export interface GuardCopy {
  title: string;
  description: string;
}

interface Guard extends GuardCopy {
  beforeUnload: (event: BeforeUnloadEvent) => void;
  blocks: (to: string) => boolean;
  /** Blocks without asking: a save is on its way, and what follows it decides. */
  holds: () => boolean;
}

export interface PendingNavigation extends GuardCopy {
  /** Leave anyway: the edits are dropped. */
  discard: () => void;
  /** Stay where you are. */
  stay: () => void;
}

const guards = new Set<Guard>();
const watchers = new Set<() => void>();
let pending: PendingNavigation | undefined;
/** The guard `pending` asks for: when it goes (the edits were saved or dropped), so does the question. */
let asking: Guard | undefined;
let lastUrl = typeof location === "undefined" ? "" : here();
/** Set while `navigate` dispatches its own popstate, and for the one traversal that an undo or a "Discard" makes. */
let internal = false;
let bypassNextPop = false;

// Each console entry carries its place in the session history (`history.state.consoleIndex`), so a blocked Back or
// Forward is undone by going the other way by as many entries, which keeps the entries on both sides (#1453).
const INDEX = "consoleIndex";
/** The place of the entry the console is showing. */
let position = 0;
const indexOf = (state: unknown) => {
  const index = state && typeof state === "object" ? (state as Record<string, unknown>)[INDEX] : undefined;
  return typeof index === "number" ? index : undefined;
};
const stamped = (state: unknown, index: number) => ({ ...(state && typeof state === "object" ? state : {}), [INDEX]: index });
if (typeof history !== "undefined") {
  const known = indexOf(history.state);
  if (known === undefined) history.replaceState(stamped(history.state, position), "");
  else position = known;
}

const blocking = (to: string) => [...guards].find(guard => guard.blocks(to));

function setPending(next: PendingNavigation | undefined, guard?: Guard) {
  pending = next;
  asking = next && guard;
  watchers.forEach(watch => watch());
}

function ask(guard: Guard, proceed: () => void) {
  if (guard.holds()) return;
  setPending({
    title: guard.title,
    description: guard.description,
    discard: () => { setPending(undefined); proceed(); },
    stay: () => setPending(undefined),
  }, guard);
}

function go(to: string, replace: boolean, state?: Record<string, unknown>) {
  const url = BASE + to;
  if (replace) history.replaceState(stamped(state, position), "", url);
  else history.pushState(stamped(state, ++position), "", url);
  lastUrl = here();
  internal = true;
  try {
    dispatchEvent(new PopStateEvent("popstate"));
  } finally {
    internal = false;
  }
}

function guarded(to: string, proceed: () => void) {
  const guard = blocking(to.split(/[?#]/)[0].replace(/\/+$/, ""));
  if (guard) ask(guard, proceed);
  else proceed();
}

export function navigate(to: string, { replace = false, state }: {
  replace?: boolean; state?: Record<string, unknown>;
} = {}) {
  guarded(to, () => go(to, replace, state));
}

/** Commit only after the same checks as a Home link. Stay in this document if persistence failed. */
export function navigateHome(persist: () => boolean | Promise<boolean>, onFallback?: () => void) {
  guarded("", async () => {
    if (!await persist()) {
      go("", true);
      onFallback?.();
      return;
    }
    // Discard already confirmed this navigation. Don't ask again at unload.
    for (const guard of guards) removeEventListener("beforeunload", guard.beforeUnload);
    location.replace(BASE);
  });
}

// Back and Forward: this listener is added when the module loads, before any page listens, so a blocked move can be
// undone (the address put back) before the page under it changes.
if (typeof window !== "undefined") {
  addEventListener("popstate", event => {
    if (internal) return;
    const index = indexOf(event.state);
    if (bypassNextPop) {
      bypassNextPop = false;
      lastUrl = here();
      if (index !== undefined) position = index;
      return;
    }
    const guard = blocking(current());
    if (!guard) {
      lastUrl = here();
      if (index !== undefined) position = index;
      return;
    }
    event.stopImmediatePropagation();
    const delta = index === undefined ? 0 : index - position;
    if (delta !== 0) {
      // Go back to the page with the edits; Discard replays the original move.
      bypassNextPop = true;
      history.go(-delta);
      ask(guard, () => {
        bypassNextPop = true;
        history.go(delta);
      });
      return;
    }
    // An entry the console didn't number (a page replaced its state): its place is unknown, so put the address back
    // with a new entry, which drops the entries after it.
    history.pushState(stamped(null, ++position), "", lastUrl);
    ask(guard, () => {
      bypassNextPop = true;
      history.back();
    });
  });
}

/**
 * Ask before leaving while `when` is true: in-app moves to anywhere `allows` doesn't accept open `NavigationPrompt`
 * with `copy`; closing or reloading the tab asks through the browser.
 *
 *   useNavigationGuard(dirty, {
 *     title: "Discard unsaved changes?",
 *     description: "Your edits to this agent's settings haven't been saved.",
 *     allows: to => to.startsWith(`agents/${id}`),   // its own tabs keep the draft
 *   });
 *
 * `holds` (a save on its way) keeps you where you are without asking.
 */
export function useNavigationGuard(when: boolean, { allows, holds, ...copy }: GuardCopy & {
  allows?: (to: string) => boolean;
  holds?: () => boolean;
}) {
  const latest = useRef({ allows, holds, copy });
  latest.current = { allows, holds, copy };
  useEffect(() => {
    if (!when) return;
    const guard: Guard = {
      beforeUnload(event) {
        event.preventDefault();
        event.returnValue = "";
      },
      get title() { return latest.current.copy.title; },
      get description() { return latest.current.copy.description; },
      blocks: to => !latest.current.allows?.(to),
      holds: () => !!latest.current.holds?.(),
    };
    // A page can tidy its address with replaceState (agents?new=1, a filter): a blocked Back puts back this one.
    lastUrl = here();
    guards.add(guard);
    addEventListener("beforeunload", guard.beforeUnload);
    return () => {
      guards.delete(guard);
      removeEventListener("beforeunload", guard.beforeUnload);
      if (asking === guard) setPending(undefined);
    };
  }, [when]);
}

/** The navigation waiting on an answer, for `NavigationPrompt`. */
export function usePendingNavigation() {
  const [value, setValue] = useState(pending);
  useEffect(() => {
    const watch = () => setValue(pending);
    watchers.add(watch);
    watch();
    return () => { watchers.delete(watch); };
  }, []);
  return value;
}

// ---- Location ------------------------------------------------------------------------------------------------------

function useLocationPart<T>(read: () => T) {
  const [value, setValue] = useState(read);
  useEffect(() => {
    const update = () => setValue(read());
    update();
    addEventListener("popstate", update);
    return () => removeEventListener("popstate", update);
  }, []);
  return value;
}

export const usePath = () => useLocationPart(current);
export const useSearch = () => useLocationPart(() => location.search);

export { runPath } from "../../../v2/shared/run-link.ts";

export function Link({ to, onClick, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  return (
    <a
      {...props}
      href={BASE + to}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(event);
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate(to);
      }}
    />
  );
}
