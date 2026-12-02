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
/** Set while `navigate` dispatches its own popstate, and for the one Back that a "Discard" replays. */
let internal = false;
let bypassNextPop = false;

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

function go(to: string, replace: boolean) {
  const url = BASE + to;
  if (replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  lastUrl = here();
  internal = true;
  try {
    dispatchEvent(new PopStateEvent("popstate"));
  } finally {
    internal = false;
  }
}

export function navigate(to: string, { replace = false }: { replace?: boolean } = {}) {
  const guard = blocking(to.split(/[?#]/)[0].replace(/\/+$/, ""));
  if (guard) ask(guard, () => go(to, replace));
  else go(to, replace);
}

// Back and Forward: this listener is added when the module loads, before any page listens, so a blocked move can be
// undone (the address put back) before the page under it changes.
if (typeof window !== "undefined") {
  addEventListener("popstate", event => {
    if (internal) return;
    if (bypassNextPop) {
      bypassNextPop = false;
      lastUrl = here();
      return;
    }
    const guard = blocking(current());
    if (!guard) {
      lastUrl = here();
      return;
    }
    event.stopImmediatePropagation();
    history.pushState(null, "", lastUrl);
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
      get title() { return latest.current.copy.title; },
      get description() { return latest.current.copy.description; },
      blocks: to => !latest.current.allows?.(to),
      holds: () => !!latest.current.holds?.(),
    };
    // A page can tidy its address with replaceState (agents?new=1, a filter): a blocked Back puts back this one.
    lastUrl = here();
    guards.add(guard);
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    addEventListener("beforeunload", beforeUnload);
    return () => {
      guards.delete(guard);
      removeEventListener("beforeunload", beforeUnload);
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
