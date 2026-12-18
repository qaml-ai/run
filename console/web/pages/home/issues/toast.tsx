import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { cn } from "@/lib/utils";

export type Toast = {
  text: string;
  /** One action on the toast's right, such as Undo or Try again. It closes the toast. */
  action?: { label: string; run: () => void };
  /** Called once when the toast goes, however it goes: timed out, replaced by the next one, or its action taken. */
  onLeave?: () => void;
};

type Shown = { toast: Toast; id: number };

// Styled like the Sessions page's toast (pages/sessions/session/toast.tsx), but it outlives whatever showed it (the issue
// drawer closes as it resolves) and tells its owner when it goes, so it renders in its own root.
let show: ((toast: Toast) => void) | undefined;
let waiting: Toast | undefined;
let mounted = false;
let live: Toast | undefined;

function finish(toast: Toast) {
  if (live !== toast) return;
  live = undefined;
  toast.onLeave?.();
}

/** One toast at a time: a new one replaces the last. */
export function showToast(toast: Toast) {
  if (live) finish(live);
  live = toast;
  if (show) return show(toast);
  waiting = toast;
  if (mounted) return;
  mounted = true;
  const host = document.createElement("div");
  host.dataset.slot = "issue-toast";
  document.body.append(host);
  createRoot(host).render(<Toaster />);
}

/** A modal keeps everything outside it inert: sit inside the top open dialog, if any, so the action stays reachable. */
function useTarget(open: boolean) {
  const [target, setTarget] = useState<HTMLElement>(document.body);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][data-open], [role="alertdialog"][data-open]');
      setTarget(dialogs[dialogs.length - 1] ?? document.body);
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["data-open"] });
    return () => observer.disconnect();
  }, [open]);
  return target;
}

/** The middle of the page's main column, so the toast sits under the content, not under the sidebar. */
function useCenter(open: boolean) {
  const [center, setCenter] = useState<number>();
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const main = document.getElementById("main")?.getBoundingClientRect();
      setCenter(main && main.width ? main.left + main.width / 2 : undefined);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);
  return center;
}

function Toaster() {
  const [shown, setShown] = useState<Shown>();
  const toast = shown?.toast;
  const [leaving, setLeaving] = useState(false);
  const held = useRef({ pointer: false, focus: false });
  const timer = useRef<number>(undefined);
  const target = useTarget(!!toast);
  const center = useCenter(!!toast);

  useEffect(() => {
    let next = 0;
    show = toast => {
      setLeaving(false);
      setShown({ toast, id: ++next });
    };
    if (waiting) show(waiting);
    waiting = undefined;
    return () => { show = undefined; };
  }, []);

  // Fade out, then go. The removal doesn't wait on the animation, which reduced motion skips.
  const leave = ({ toast, id }: Shown) => {
    finish(toast);
    setLeaving(true);
    window.setTimeout(() => setShown(current => (current?.id === id ? undefined : current)), 150);
  };
  // Long enough to read the sentence and reach the action; paused while the pointer or focus is on it.
  const duration = toast?.action ? 8000 : 4000;
  const start = () => {
    window.clearTimeout(timer.current);
    const current = shown;
    if (!held.current.pointer && !held.current.focus && current) timer.current = window.setTimeout(() => leave(current), duration);
  };
  useEffect(() => {
    if (!shown) return;
    // Replacing a focused action with plain text removes the button without a blur event.
    if (!shown.toast.action) held.current.focus = false;
    start();
    return () => window.clearTimeout(timer.current);
  }, [shown?.id]);
  const hold = (reason: "pointer" | "focus", on: boolean) => {
    held.current[reason] = on;
    start();
  };

  if (!toast) return null;
  return createPortal(
    <div role="status" aria-live="polite" aria-atomic="true"
      style={center === undefined ? undefined : { left: center }}
      onPointerEnter={() => hold("pointer", true)} onPointerLeave={() => hold("pointer", false)}
      onFocus={() => hold("focus", true)} onBlur={() => hold("focus", false)}
      className={cn(
        "bg-foreground text-background pointer-events-auto fixed bottom-7 left-1/2 z-[100] flex w-max max-w-[min(640px,calc(100vw-32px))] -translate-x-1/2 items-center gap-4 px-3.5 py-2.5 text-[13px]/[18px]",
        "animate-in fade-in-0 slide-in-from-bottom-2 duration-150 motion-reduce:animate-none",
        leaving && "animate-out fade-out-0 slide-out-to-bottom-2 [animation-fill-mode:forwards] motion-reduce:hidden",
      )}>
      <span className="text-pretty">{toast.text}</span>
      {toast.action && (
        <button type="button"
          onClick={() => {
            const { run } = toast.action!;
            held.current = { pointer: false, focus: false };
            setShown(undefined);
            run();
            finish(toast);
          }}
          className="focus-visible:ring-background focus-visible:ring-offset-foreground -my-1 shrink-0 cursor-pointer px-0.5 py-1 font-semibold underline underline-offset-[3px] outline-none hover:decoration-2 focus-visible:ring-2 focus-visible:ring-offset-2">
          {toast.action.label}
        </button>
      )}
    </div>,
    target,
  );
}
