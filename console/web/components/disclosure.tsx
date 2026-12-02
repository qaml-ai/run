import { useRef, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { revealSoon } from "@/lib/focus";

/**
 * A closed section that names what's in it ("Activity · 2 not delivered"), with the same trigger and spacing as
 * `Advanced`, so the two look alike side by side. Opening and closing animate. For a detail sheet's rarer parts:
 * activity, details, limits. With `reveal`, what it opens to is scrolled into view (a sheet's last sections open below
 * the fold, on phones most of all).
 *
 *   <Disclosure title="Details" reveal>…</Disclosure>
 */
export function Disclosure({ title, meta, open, defaultOpen, onOpenChange, reveal, children, id, className }: {
  title: string;
  /** Muted words after the title: a count, a state. */
  meta?: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  reveal?: boolean;
  children: ReactNode;
  id?: string;
  className?: string;
}) {
  const content = useRef<HTMLDivElement>(null);
  return (
    <Collapsible
      id={id}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={next => {
        onOpenChange?.(next);
        if (next && reveal) revealSoon(() => content.current, "nearest");
      }}
      className={className}
    >
      <CollapsibleTrigger className="group/disclosure text-foreground focus-visible:ring-ring focus-visible:ring-offset-background flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-[13px]/5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
        <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/disclosure:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        {title}
        {meta && <span className="text-muted-foreground min-w-0 truncate font-normal">· {meta}</span>}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div ref={content} className="grid gap-4 pt-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
