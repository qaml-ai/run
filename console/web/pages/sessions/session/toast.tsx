import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

export type ToastInput = {
  text: ReactNode;
  /** What screen readers hear, when the visible text ticks (a countdown) and shouldn't be read out every second. */
  label?: string;
  action?: { label: string; onClick: () => void };
  /** Stays until it's replaced or dismissed (a hold that can still be undone). */
  sticky?: boolean;
};
type Shown = ToastInput & { id: number };

const SHOWN_MS = 5_000;
let ids = 0;

/** One toast at a time: a new one replaces the last. */
export function useToast() {
  const [toast, setToast] = useState<Shown>();
  const show = useCallback((input: ToastInput) => {
    const id = ++ids;
    setToast({ ...input, id });
    return id;
  }, []);
  const dismiss = useCallback((id?: number) => setToast(old => id === undefined || old?.id === id ? undefined : old), []);
  useEffect(() => {
    if (!toast || toast.sticky) return;
    const timer = window.setTimeout(() => dismiss(toast.id), SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [toast, dismiss]);
  return { toast, show, dismiss };
}
export type Toaster = ReturnType<typeof useToast>;

const EDGE = 28;
const GAP = 12;

/**
 * Bottom centre of the page's column, ink on paper, square. It rises above `avoid` (the live panel's buttons) when
 * they'd be under it, so it never covers them.
 */
function usePlace(avoid: RefObject<HTMLElement | null> | undefined, toast: HTMLElement | null, active: boolean) {
  const [place, setPlace] = useState<{ left: number; bottom: number }>();
  useLayoutEffect(() => {
    if (!active) return;
    const update = () => {
      const main = document.getElementById("main")?.getBoundingClientRect();
      const left = main && main.width ? main.left + main.width / 2 : innerWidth / 2;
      const height = toast?.offsetHeight ?? 40;
      let bottom = EDGE;
      const zone = avoid?.current?.getBoundingClientRect();
      if (zone && zone.height && zone.top < innerHeight && zone.bottom > innerHeight - EDGE - height - GAP) {
        bottom = Math.max(EDGE, innerHeight - zone.top + GAP);
      }
      setPlace(old => old?.left === left && old.bottom === bottom ? old : { left, bottom });
    };
    update();
    addEventListener("resize", update);
    addEventListener("scroll", update, { capture: true, passive: true });
    return () => {
      removeEventListener("resize", update);
      removeEventListener("scroll", update, { capture: true });
    };
  }, [avoid, toast, active]);
  return place;
}

export function Toast({ toast, avoid }: { toast?: Shown; avoid?: RefObject<HTMLElement | null> }) {
  // The last toast stays while it fades out.
  const [shown, setShown] = useState(toast);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (toast) {
      setShown(toast);
      setLeaving(false);
      return;
    }
    setLeaving(true);
    const timer = window.setTimeout(() => {
      setShown(undefined);
      setLeaving(false);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [toast]);
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const place = usePlace(avoid, element, !!shown);

  return createPortal(
    // The region is always there, so a toast that appears in it is announced.
    <div role="status" aria-live="polite" aria-atomic="true">
      {shown && (
        <div
          key={shown.id}
          ref={setElement}
          style={place ? { left: place.left, bottom: place.bottom } : { left: "50%", bottom: EDGE }}
          className={cn(
            "bg-foreground text-background fixed z-50 flex max-w-[min(640px,calc(100vw-32px))] -translate-x-1/2 items-center gap-4 px-3.5 py-2.5 text-[13px]/[18px]",
            "transition-[opacity,translate] duration-150 ease-out starting:translate-y-1 starting:opacity-0 motion-reduce:transition-none",
            leaving && "opacity-0",
          )}
        >
          {shown.label ? (
            <>
              <span aria-hidden="true" className="tabular-nums">{shown.text}</span>
              <span className="sr-only">{shown.label}</span>
            </>
          ) : <span>{shown.text}</span>}
          {shown.action && (
            <button
              type="button"
              onClick={shown.action.onClick}
              className="focus-visible:ring-background focus-visible:ring-offset-foreground -my-1 shrink-0 cursor-pointer px-0.5 py-1 font-semibold underline underline-offset-[3px] outline-none hover:decoration-2 focus-visible:ring-2 focus-visible:ring-offset-2"
            >
              {shown.action.label}
            </button>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
