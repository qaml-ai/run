import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { ArrowLeft, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetBody, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { closeDrawer } from "@/lib/drawers";
import { inlineLinkStyle } from "./inline-link";

export type ObsDrawerProps = {
  title: string;
  status?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
};

export function ObsDrawer({ title, status, meta, actions, children }: ObsDrawerProps) {
  const body = useRef<HTMLDivElement>(null);
  const previous = history.state?.previousDrawerTitle;
  useLayoutEffect(() => {
    history.replaceState({ ...history.state, drawerTitle: title }, "");
  }, [title]);
  useEffect(() => () => {
    // Give the sheet a chance to restore its opener. A pasted drawer link has none, so focus lands on the page's main
    // region instead of <body>. The sheet can finish restoring a frame or two late, so check again shortly after.
    // Restore focus only on the page that closed the drawer. Its window owns both callbacks.
    const main = document.getElementById("main");
    const view = main?.ownerDocument.defaultView;
    if (!main || !view) return;
    const toMain = () => {
      const { activeElement, body } = main.ownerDocument;
      if (main.isConnected && (!activeElement || activeElement === body)) main.focus({ preventScroll: true });
    };
    view.requestAnimationFrame(() => {
      toMain();
      view.setTimeout(toMain, 150);
    });
  }, []);
  return (
    <Sheet open onOpenChange={open => { if (!open) closeDrawer(); }}>
      <SheetContent side="right" initialFocus={body} showCloseButton={false}
        overlayClassName="bg-foreground/20 supports-backdrop-filter:backdrop-blur-none"
        className="h-dvh w-full border-t-0 shadow-[-16px_0_40px_rgb(17_17_19/0.10)] data-starting-style:translate-x-full data-starting-style:translate-y-0 data-ending-style:translate-x-full data-ending-style:translate-y-0 sm:max-w-[680px]">
        <div className="flex h-[52px] shrink-0 items-center gap-2 border-b pr-4 pl-6">
          {previous && (
            <button type="button" onClick={() => history.back()}
              className="group focus-visible:ring-ring flex min-w-0 cursor-pointer items-center gap-1.5 text-[13px]/5 outline-none focus-visible:ring-2">
              <ArrowLeft className="size-3.5 shrink-0" />
              <span className={inlineLinkStyle + " group-hover:decoration-foreground truncate"}>{previous}</span>
            </button>
          )}
          <Button className="ml-auto shrink-0" variant="ghost" size="icon-sm" aria-label="Close" onClick={closeDrawer}><X /></Button>
        </div>
        <SheetBody ref={body} tabIndex={-1} className="block p-6 outline-none">
          {status && <div className="mb-2 flex flex-wrap items-center gap-2">{status}</div>}
          <SheetTitle className="text-xl/7 break-words">{title}</SheetTitle>
          {meta && <div className="text-muted-foreground mt-1 text-[13px]/5 break-words">{meta}</div>}
          {actions && <div className="mt-4 flex flex-wrap items-center gap-2">{actions}</div>}
          <div className="mt-8">{children}</div>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
