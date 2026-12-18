import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { inlineLinkStyle } from "@/components/obs/inline-link";

/**
 * Where Summarize history replaced older messages: one quiet line at the top of the conversation that opens to the
 * summary the agent now remembers them by.
 */
export function EarlierSummary({ summary }: { summary: string }) {
  return (
    <Collapsible className="mb-5 text-[13px]/5">
      <CollapsibleTrigger className="group/summary text-muted-foreground hover:text-foreground focus-visible:ring-ring flex cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background">
        <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/summary:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        <span className={`${inlineLinkStyle} text-current`}>Earlier messages were summarized</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="bg-card mt-2 border px-3.5 py-3">
          <p className="text-muted-foreground mb-1.5 text-xs/[18px]">What the agent remembers of those messages</p>
          <p className="break-words whitespace-pre-wrap">{summary}</p>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
