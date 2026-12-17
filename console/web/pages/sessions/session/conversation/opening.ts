import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Looking for a linked run that's older than the first page reads back this many pages at most. */
const MAX_PAGES = 10;
const GAP = 24;

/**
 * Where the Conversation opens (SPEC.md section 2, "Opening position"): at a run a link names (`#<runId>`), tinted
 * briefly; otherwise at the newest run, unless a run is live, when the page stays at its top where the live panel is.
 * Wait for the conversation, its runs and its folded messages to lay out.
 */
export function useOpeningPosition({ ready, live, hasEarlier, loadingEarlier, loadEarlier, column, end }: {
  ready: boolean;
  live: boolean;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  loadEarlier: () => void;
  column: RefObject<HTMLElement | null>;
  end: RefObject<HTMLElement | null>;
}): { opened: boolean; flash?: string } {
  const [phase, setPhase] = useState<"waiting" | "measure" | "done">("waiting");
  const [flash, setFlash] = useState<string>();
  const pages = useRef(0);
  const moved = useRef(false);

  // A drawer can link to a different run without unmounting the conversation.
  useEffect(() => {
    let hash = location.hash;
    const followLink = () => {
      if (location.hash === hash) return;
      hash = location.hash;
      setFlash(undefined);
      if (!hash) return;
      pages.current = 0;
      moved.current = false;
      setPhase("waiting");
    };
    addEventListener("popstate", followLink);
    addEventListener("hashchange", followLink);
    return () => {
      removeEventListener("popstate", followLink);
      removeEventListener("hashchange", followLink);
    };
  }, []);

  // Someone who scrolls while the conversation loads keeps their place.
  useEffect(() => {
    if (phase === "done") return;
    const keys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
    const scrolled = (event: Event) => {
      const typing = event.target instanceof Element && event.target.closest("input, textarea, [contenteditable]");
      if (!(event instanceof KeyboardEvent) || (keys.has(event.key) && !typing)) moved.current = true;
    };
    const events = ["wheel", "touchmove", "keydown"] as const;
    for (const type of events) addEventListener(type, scrolled, { passive: true });
    return () => { for (const type of events) removeEventListener(type, scrolled); };
  }, [phase === "done"]);

  // A first pass lets folded messages settle; the second measures them.
  useLayoutEffect(() => {
    if (phase === "waiting" && ready && !loadingEarlier) setPhase("measure");
  });
  useLayoutEffect(() => {
    if (phase !== "measure") return;
    const anchor = location.hash.slice(1);
    const found = anchor ? column.current?.querySelector<HTMLElement>(`[data-block][id="${CSS.escape(anchor)}"]`) : undefined;
    if (anchor && !found && hasEarlier && pages.current < MAX_PAGES) {
      pages.current++;
      setPhase("waiting");
      loadEarlier();
      return;
    }
    setPhase("done");
    if (moved.current) return;
    if (found) {
      found.scrollIntoView({ block: "center", behavior: "instant" });
      setFlash(anchor);
      return;
    }
    if (live) return;
    const runs = column.current?.querySelectorAll<HTMLElement>("[data-block]");
    const newest = runs?.[runs.length - 1];
    if (!newest) return;
    // Show the newest run with the box under it when both fit; a long run shows from its start.
    const top = newest.getBoundingClientRect().top + scrollY - GAP;
    const bottom = (end.current ?? newest).getBoundingClientRect().bottom + scrollY + GAP - innerHeight;
    scrollTo({ top: Math.max(0, Math.min(top, bottom)), behavior: "instant" });
  }, [phase]);

  return { opened: phase === "done", flash };
}

/**
 * A reader at the end of the conversation stays there as it grows: a message sent, a live run's line, a reply
 * that lands. Reading further up, or anything added above, leaves the page where it is.
 */
export function useKeepEndInView(end: RefObject<HTMLElement | null>, { enabled, endKey }: { enabled: boolean; endKey: string }) {
  const atEnd = useRef(false);
  useEffect(() => {
    const check = () => {
      const box = end.current?.getBoundingClientRect();
      atEnd.current = !!box && box.top < innerHeight && box.bottom > 0;
    };
    check();
    addEventListener("scroll", check, { passive: true });
    addEventListener("resize", check);
    return () => {
      removeEventListener("scroll", check);
      removeEventListener("resize", check);
    };
  }, [end, enabled]);
  useLayoutEffect(() => {
    if (!enabled || !atEnd.current) return;
    const below = (end.current?.getBoundingClientRect().bottom ?? 0) + GAP - innerHeight;
    if (below > 0) scrollBy({ top: below, behavior: "instant" });
  }, [endKey]);
}
