import { type ReactNode, type Ref } from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

/**
 * The fields most people leave alone, closed under one line that names what's inside: "Advanced · repository, model
 * key set". Opening and closing animate. Use it at the foot of a form, never for a required field.
 *
 *   <Advanced contents="reply URL, signing secret">…fields…</Advanced>
 */
export function Advanced({ contents, open, defaultOpen, onOpenChange, children, className, ref }: {
  /** What's inside, in words, lower case: "repository, model key set". */
  contents: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <Collapsible ref={ref} open={open} defaultOpen={defaultOpen} onOpenChange={next => onOpenChange?.(next)} className={className}>
      <CollapsibleTrigger className="group/advanced text-foreground focus-visible:ring-ring focus-visible:ring-offset-background flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-[13px]/5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
        <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/advanced:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        Advanced
        <span className="text-muted-foreground min-w-0 truncate font-normal">· {contents}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-5 pt-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
