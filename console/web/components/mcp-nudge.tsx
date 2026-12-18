import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useMcpConnect } from "@/components/mcp-connect";
import type { AgentSummary } from "@/lib/api";
import { useAgentIndex } from "@/lib/agent-index";
import { ASK_TOOLS, askPrompts, askText, endNudge, GENERAL_ASKS, nudgeEnded, type Ask } from "@/lib/mcp-nudge";
import { routeFor } from "@/lib/nav";
import { usePreview } from "@/lib/preview";
import { usePath } from "@/lib/router";
import { cn } from "@/lib/utils";

/** The page settles before the card comes in, so it never competes with the page loading. */
const APPEAR_MS = 2500;
/** The card's distance from the window's bottom (its frame's `bottom-6`). Its right edge is the page column's. */
const EDGE = 24;
/** Scrolled to the bottom, the page's last content ends this far above the card. */
const CLEARANCE = 24;
/** The desktop sidebar's breakpoint (`lg`). On a phone there's no terminal to run the steps in. */
const DESKTOP = "(min-width: 64rem)";
const NAMES = ASK_TOOLS.map(item => item.name);
const CARET = "bg-foreground ml-px inline-block h-[1.05em] w-[1.5px] translate-y-[0.18em]";

/**
 * The nudge to use camelRun from a coding tool: a card in the page's bottom-right corner, over the page, on a
 * computer-size screen. The shell places it, 24px above the window's foot with its right edge on the page column's.
 * Covering the page is the point: closing it is what gets it read. "Ask Claude Code" (the name rolls to Codex and
 * Antigravity) over something you could ask it about your own agents, typed out, and "Add camelRun to your tool",
 * which opens the steps.
 *
 * It shows once Get started is closed and stays, page after page and visit after visit, until it's closed with × or
 * something was copied from the steps and the dialog closed. This browser remembers that per person. Dialogs, sheets
 * and menus sit above it. While it shows, `onRoom` gets the room the page needs at its foot so its last content can
 * scroll clear of the card. The account menu opens the same steps any time.
 */
export function McpNudge({ account, eligible, onRoom }: {
  account: string;
  eligible: boolean;
  onRoom?: (px: number) => void;
}) {
  const connect = useMcpConnect();
  const [ended, setEnded] = useState(() => nudgeEnded(account));
  const { agents } = useAgentIndex();
  const onEnded = useCallback(() => setEnded(true), []);
  useEffect(() => {
    const check = () => setEnded(nudgeEnded(account));
    window.addEventListener("storage", check);
    check();
    return () => window.removeEventListener("storage", check);
  }, [account]);

  if (ended || !eligible || !connect || typeof ResizeObserver !== "function") return null;
  return <NudgeCard account={account} agents={agents} onEnded={onEnded} onRoom={onRoom} />;
}

function NudgeCard({ account, agents, onEnded, onRoom }: {
  account: string;
  agents?: AgentSummary[];
  onEnded: () => void;
  onRoom?: (px: number) => void;
}) {
  const [candidates, setCandidates] = useState<Ask[]>();
  const shown = candidates !== undefined;
  const connect = useMcpConnect()!;
  const titleId = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const card = useRef<HTMLElement>(null);
  const quote = useRef<HTMLDivElement>(null);
  const fitting = useFittingPrompts(quote, candidates);
  // A session page is for reading a conversation and answering it: the card sits still there, on its first ask. That
  // ask mustn't be about another session (it reads as a mix-up), so one that names a session gives way to a general one.
  const still = useOnSessionPage();
  const prompts = useMemo(() => {
    if (!still || !fitting[0]?.name) return fitting;
    // The cost question first. If it's already later in the rotation, a general ask not yet in it takes that place.
    const cost = GENERAL_ASKS[1];
    const unused = GENERAL_ASKS.find(ask => !fitting.includes(ask));
    return [cost, ...fitting.slice(1).map(ask => (ask === cost && unused ? unused : ask))];
  }, [still, fitting]);
  const { visible, reduced } = useCardEnvironment(card);
  const available = visible && !connect.isOpen && !connect.finished && !leaving;
  // Take the agent list once, at entrance. A slow read or a refresh mustn't restart the timer or the typing.
  const enter = useEffectEvent(() => {
    if (nudgeEnded(account)) onEnded();
    else if (onScreen(card.current)) setCandidates(askPrompts(agents));
  });
  // Only time on a desktop-size window, in an unobscured foreground tab, counts toward the entrance.
  useEffect(() => {
    if (!available || shown) return;
    const timer = setTimeout(enter, APPEAR_MS);
    return () => clearTimeout(timer);
  }, [account, available, shown]);
  useRoom(card, shown, onRoom);

  const loop = useAskLoop(prompts, {
    enabled: !reduced,
    still,
    held: shown && (hovered || focused || connect.isOpen),
    frozen: !shown || !visible || leaving,
  });

  // Making the card inert can itself drop focus onto the body. Remember who owned it before that happens.
  const ownedFocus = useRef(false);
  const leave = useCallback(() => {
    ownedFocus.current = !!card.current?.contains(document.activeElement);
    setLeaving(true);
  }, []);
  useLayoutEffect(() => {
    const element = card.current;
    return () => {
      if (element?.contains(document.activeElement) || (ownedFocus.current && document.activeElement === document.body)) {
        document.getElementById("main")?.focus({ preventScroll: true });
      }
    };
  }, []);
  useEffect(() => {
    if (connect.finished) leave();
  }, [connect.finished, leave]);

  useLayoutEffect(() => {
    const element = card.current;
    if (!leaving || !element) return;
    const style = getComputedStyle(element);
    if (reduced || !shown || !visible || style.animationName === "none" || style.animationDuration === "0s") {
      onEnded();
      return;
    }
    const cancel = (event: AnimationEvent) => {
      // Starting the exit may itself cancel the entrance.
      if (event.target === element && event.animationName !== "enter") onEnded();
    };
    const moved = () => { ownedFocus.current = false; };
    document.addEventListener("focusin", moved);
    element.addEventListener("animationcancel", cancel);
    // Some browsers suppress both events when animations are disabled. The exit lasts 200ms.
    const timer = setTimeout(onEnded, 250);
    return () => {
      document.removeEventListener("focusin", moved);
      element.removeEventListener("animationcancel", cancel);
      clearTimeout(timer);
    };
  }, [leaving, reduced, shown, visible, onEnded]);

  return (
    <section
      ref={card}
      aria-labelledby={titleId}
      data-slot="mcp-nudge"
      aria-hidden={!shown || undefined}
      inert={!shown || leaving}
      // The shell's frame holds it over the page (z-40), below every dialog, sheet, menu and tooltip (z-50), and lets
      // clicks through everywhere else. It has to read as on top of the panels it covers, which share its ground in
      // light: a deep shadow lifts it there; in dark, where shadows hardly show, it's a step lighter with a firmer
      // border. Gone below the desktop breakpoint, in case the window narrows after it came in.
      className={cn(
        "group bg-popover text-popover-foreground hover:border-strong hover:bg-accent dark:bg-muted dark:border-strong/60 pointer-events-auto relative w-72 border px-4 pt-3.5 pb-4 shadow-[0_12px_32px_-8px_rgb(17_17_19/.22),0_2px_6px_rgb(17_17_19/.08)] transition-colors max-lg:hidden motion-reduce:animate-none dark:shadow-[0_12px_32px_-8px_rgb(0_0_0/.7),0_2px_6px_rgb(0_0_0/.5)]",
        !shown
          ? "invisible"
          : leaving
            ? "animate-out fade-out-0 slide-out-to-bottom-1 duration-200 ease-in"
            : "animate-in fade-in-0 slide-in-from-bottom-2 duration-500 ease-out",
      )}
      style={{ animationFillMode: leaving ? "forwards" : undefined }}
      onAnimationEnd={event => {
        if (leaving && event.target === event.currentTarget && event.animationName !== "enter") onEnded();
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <h2 id={titleId} className="flex min-w-0 items-center gap-x-[0.28em] pr-7 text-sm/6 font-semibold">
        <span aria-hidden="true">Ask</span>
        <WordRoll words={NAMES} index={loop.index} still={reduced || still} />
        <span className="sr-only">Ask Claude Code, Codex or Antigravity</span>
      </h2>
      <div ref={quote} aria-hidden="true" className="pt-1 pb-3">
        <TypedQuote prompts={prompts} loop={loop} />
      </div>
      <p className="sr-only">{`For example: “${askText(prompts[0])}”`}</p>
      <button
        type="button"
        // The whole card opens the steps: this button's box stretches over it (the × sits above).
        className="focus-visible:after:ring-ring focus-visible:after:ring-offset-popover flex cursor-pointer items-center gap-1.5 text-[13px]/5 font-medium outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-offset-2"
        onClick={() => connect.open({ fromCard: true, tool: ASK_TOOLS[loop.index].tool, prompt: askText(prompts[loop.index]) })}
      >
        Add camelRun to your tool
        <ArrowRight aria-hidden="true" className="size-3.5 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
      </button>
      {/* After the button in the tab order, so a keyboard reaches what the card offers before its ×. Closing is for
          good; the account menu keeps the steps. No tooltip: the × says what it does. */}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Close"
        className="text-muted-foreground hover:text-foreground absolute top-2.5 right-2 z-10 size-7"
        onClick={() => {
          endNudge(account, "dismissed");
          leave();
        }}
      >
        <X />
      </Button>
    </section>
  );
}

/** The new console's page for one session, where text typing itself out would pull the eye from the conversation. */
function useOnSessionPage() {
  const path = usePath();
  const preview = usePreview();
  return preview && routeFor(path, { preview }).page === "session";
}

/**
 * While the card shows, the page keeps room at its foot as tall as the card and its margins, so scrolled to the bottom
 * nothing is left under it. Below the desktop breakpoint the card isn't laid out, and asks for none.
 */
function useRoom(card: React.RefObject<HTMLElement | null>, shown: boolean, onRoom?: (px: number) => void) {
  useLayoutEffect(() => {
    const element = card.current;
    if (!onRoom || !element || !shown) return;
    const measure = () => onRoom(element.offsetHeight ? element.offsetHeight + EDGE + CLEARANCE : 0);
    let observer: ResizeObserver | undefined;
    try {
      observer = new ResizeObserver(measure);
      observer.observe(element);
    } catch {
      // Without it, the room is measured once.
    }
    measure();
    return () => {
      observer?.disconnect();
      onRoom(0);
    };
  }, [card, shown, onRoom]);
}

/**
 * The thing to ask, typed out inside quotation marks: a quote, not a field (no box, no send button). It's always two
 * lines, broken where a person would pause, with the agent's name kept whole; the quote is as tall as the tallest ask
 * from the start, so the card never changes height while it types.
 */
function TypedQuote({ prompts, loop }: { prompts: Ask[]; loop: AskLoop }) {
  const typing = loop.phase === "typing" || loop.phase === "wait";
  return (
    <p className="text-muted-foreground grid text-[13px]/5 whitespace-pre-line">
      {prompts.map(ask => (
        <span key={askText(ask)} className="invisible [grid-area:1/1]">
          <AskLines ask={ask} chars={Infinity} />”
        </span>
      ))}
      <span className={cn("transition-opacity duration-200 [grid-area:1/1]", loop.phase === "clear" && "opacity-0")}>
        {/* The opening mark hangs in the card's margin, so the ask's lines start on the card's one left edge. */}
        <span className="absolute -translate-x-full">“</span>
        <AskLines ask={prompts[loop.index]} chars={loop.chars} />
        {typing ? <span className={CARET} /> : "”"}
      </span>
    </p>
  );
}

/** The ask's first `chars` characters, its two lines split by a line break and its agent's name unbroken. */
function AskLines({ ask, chars }: { ask: Ask; chars: number }) {
  const text = `${ask.lines[0]}\n${ask.lines[1]}`.slice(0, chars);
  const start = ask.name ? ask.lines[0].indexOf(ask.name) : -1;
  if (!ask.name || start < 0 || text.length <= start) return <>{text}</>;
  const end = Math.min(text.length, start + ask.name.length);
  return (
    <>
      {text.slice(0, start)}
      <span className="whitespace-nowrap">{text.slice(start, end)}</span>
      {text.slice(end)}
    </>
  );
}

// ---- Motion.

type AskPhase = "wait" | "typing" | "hold" | "clear" | "rest";
interface AskLoop { index: number; chars: number; phase: AskPhase }

/** The loop plays once per page load: back from Get started, the card rests on its first ask. */
let loopPlayed = false;

/** Before the first ask types: the card's own entrance finishes first. */
const START_MS = 700;
const HOLD_MS = 2600;
const CLEAR_MS = 220;

const REST: AskLoop = { index: 0, chars: Infinity, phase: "rest" };

/**
 * Types each ask out, holds it and clears it, once round, then rests on the first. Hover, focus or an open dialog
 * settle the current ask, even mid-fade. A hidden tab or card freezes it. `still` shows the first ask at rest and
 * pauses the loop where it is, without counting it as played: it goes on from there on the next page.
 */
function useAskLoop(prompts: Ask[], { enabled, still = false, held, frozen }: {
  enabled: boolean; still?: boolean; held: boolean; frozen: boolean;
}): AskLoop {
  const [state, setState] = useState<AskLoop & { round: number }>(() =>
    enabled && !loopPlayed
      ? { index: 0, chars: 0, phase: "wait", round: 0 }
      : { ...REST, round: 1 },
  );
  useEffect(() => {
    if (state.phase === "rest") loopPlayed = true;
  }, [state.phase]);
  const settled = state.round > 0 && state.index === 0 ? "rest" : "hold";
  if (held && state.phase !== "hold" && state.phase !== "rest") {
    setState({ ...state, chars: Infinity, phase: settled });
  }
  useEffect(() => {
    if (!enabled || still || held || frozen || state.phase === "rest") return;
    const index = (state.index + 1) % prompts.length;
    let delay = 0;
    let next = state;
    if (state.phase === "wait") {
      delay = START_MS;
      next = { ...state, phase: "typing" };
    } else if (state.phase === "typing") {
      const text = prompts[state.index].lines.join("\n");
      if (state.chars < text.length) {
        // A little unevenness, so it reads as typed rather than revealed; a short pause at a space or the line's end.
        delay = 26 + Math.round(Math.random() * 28) + (/\s/.test(text[state.chars - 1] ?? "") ? 34 : 0);
        next = { ...state, chars: state.chars + 1 };
      } else {
        next = { ...state, chars: Infinity, phase: settled };
      }
    } else if (state.phase === "hold") {
      delay = HOLD_MS;
      next = { ...state, phase: "clear" };
    } else if (state.phase === "clear") {
      delay = CLEAR_MS;
      next = { index, chars: 0, phase: "typing", round: index === 0 ? state.round + 1 : state.round };
    }
    const timer = setTimeout(() => setState(next), delay);
    return () => clearTimeout(timer);
  }, [state, prompts, enabled, still, held, frozen, settled]);
  return enabled && !still ? state : REST;
}

/**
 * A word that rolls up out of its line as the next one rolls in. Its box is one line tall and as wide as the word.
 * `still` (reduced motion) shows only the current word: with animations off, the outgoing word's animationend never
 * fires, so it would otherwise stay stacked on the new one.
 */
function WordRoll({ words, index, still = false, className }: {
  words: readonly string[];
  index: number;
  still?: boolean;
  className?: string;
}) {
  const [shown, setShown] = useState({ current: index, previous: undefined as number | undefined, n: 0 });
  if (shown.current !== index) setShown({ current: index, previous: still ? undefined : shown.current, n: shown.n + 1 });
  else if (still && shown.previous !== undefined) setShown({ ...shown, previous: undefined });
  return (
    <span aria-hidden="true" className={cn("grid overflow-hidden", className)}>
      {shown.previous !== undefined && (
        <span
          key={`out-${shown.n}`}
          className="nudge-word-out whitespace-nowrap [grid-area:1/1]"
          onAnimationEnd={() => setShown(value => (value.n === shown.n ? { ...value, previous: undefined } : value))}
        >
          {words[shown.previous]}
        </span>
      )}
      <span key={`in-${shown.n}`} className={cn("whitespace-nowrap [grid-area:1/1]", shown.n > 0 && !still && "nudge-word-in")}>
        {words[shown.current]}
      </span>
    </span>
  );
}

/** Measure unwrapped lines in the quote's actual font. The opening mark hangs outside the column. */
function fittingPrompts(quote: HTMLElement, candidates: Ask[]): Ask[] {
  const width = quote.getBoundingClientRect().width;
  const paragraph = quote.firstElementChild;
  if (!width || !paragraph || !candidates.some(ask => ask.name)) return candidates;

  // Put all the probes in place before reading any widths, so the browser lays them out together.
  const line = (text: string, typing: boolean) => {
    const probe = document.createElement("span");
    probe.className = "absolute invisible whitespace-nowrap";
    probe.textContent = text;
    if (typing) {
      const caret = document.createElement("span");
      caret.className = CARET;
      probe.append(caret);
    }
    paragraph.append(probe);
    return probe;
  };
  const probes = candidates.map(({ name, lines }) => name
    ? [line(lines[0], true), line(lines[1], true), line(lines[1] + "”", false)]
    : []);
  try {
    let general = 0;
    return candidates.map((ask, i) => ask.name && probes[i].every(probe => probe.getBoundingClientRect().width <= width)
      ? ask : GENERAL_ASKS[general++]);
  } finally {
    for (const probe of probes.flat()) probe.remove();
  }
}

/** The asks whose lines fit the card, checked again once a late font changes the widths. */
function useFittingPrompts(quote: React.RefObject<HTMLElement | null>, candidates?: Ask[]) {
  const [prompts, setPrompts] = useState(() => askPrompts());
  useLayoutEffect(() => {
    const ask = quote.current;
    if (!ask || !candidates) return;
    let active = true;
    const measure = () => {
      if (!active) return;
      const next = fittingPrompts(ask, candidates);
      setPrompts(previous => next.every((prompt, i) => prompt === previous[i]) ? previous : next);
    };
    measure();
    let observer: ResizeObserver | undefined;
    try {
      observer = new ResizeObserver(measure);
      observer.observe(ask);
      void document.fonts?.ready?.then(measure, () => {});
      document.fonts?.addEventListener?.("loadingdone", measure);
    } catch {
      active = false;
    }
    return () => {
      active = false;
      observer?.disconnect();
      document.fonts?.removeEventListener?.("loadingdone", measure);
    };
  }, [quote, candidates]);
  return prompts;
}

/** A foreground tab, a desktop-size window, and no modal hiding the console. */
function onScreen(card: HTMLElement | null) {
  return document.visibilityState === "visible" && !!card && matchMedia(DESKTOP).matches
    && !card.parentElement?.closest('[inert], [aria-hidden="true"]');
}

/** Keep the optional card hidden if the browser can't track visibility, window size or motion preferences. */
function useCardEnvironment(card: React.RefObject<HTMLElement | null>) {
  const [visible, setVisible] = useState(false);
  const [reduced, setReduced] = useState(false);
  useLayoutEffect(() => {
    if (typeof matchMedia !== "function" || typeof MutationObserver !== "function") return;
    let motion: MediaQueryList;
    let desktop: MediaQueryList;
    let observer: MutationObserver | undefined;
    const update = () => {
      setVisible(onScreen(card.current));
      setReduced(motion.matches);
    };
    try {
      motion = matchMedia("(prefers-reduced-motion: reduce)");
      desktop = matchMedia(DESKTOP);
      if (!motion?.addEventListener || !motion.removeEventListener || !desktop?.addEventListener || !desktop.removeEventListener) return;
      // Base UI hides the rest of the console from assistive technology while a modal is open.
      observer = new MutationObserver(update);
      for (let node = card.current?.parentElement; node; node = node.parentElement) {
        observer.observe(node, { attributeFilter: ["aria-hidden", "inert"] });
      }
      motion.addEventListener("change", update);
      desktop.addEventListener("change", update);
    } catch {
      observer?.disconnect();
      return;
    }
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      observer.disconnect();
      motion.removeEventListener("change", update);
      desktop.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [card]);
  return { visible, reduced };
}
