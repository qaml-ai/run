import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { BuiltinSuite } from "@/lib/api";
import { toggleTool, TOOLS, type ToolInfo } from "@/lib/tools";
import { cn } from "@/lib/utils";

/**
 * Choose an agent's built-in tools: a framed list of checkbox rows, each the tool's name in Geist Mono and one plain
 * line on what it does. The four everyday tools come first; the rest sit under "More tools", closed, whose line names
 * the ones already chosen ("More tools · human"). Built-ins it doesn't list (set from code, like `skills`) stay in the
 * value through every change.
 */
export function ToolPicker({ value, onChange, disabled, className }: {
  value: BuiltinSuite[];
  onChange: (value: BuiltinSuite[]) => void;
  disabled?: boolean;
  className?: string;
}) {
  const common = TOOLS.filter(tool => tool.common);
  const more = TOOLS.filter(tool => !tool.common);
  const chosenMore = more.filter(tool => value.includes(tool.id)).map(tool => tool.id);
  const [open, setOpen] = useState(false);
  const toggle = (id: BuiltinSuite, on: boolean) => onChange(toggleTool(value, id, on));

  return (
    <div data-slot="tool-picker" role="group" aria-label="Tools" className={cn("bg-card border", className)}>
      <div className="divide-y">
        {common.map(tool => <ToolRow key={tool.id} tool={tool} checked={value.includes(tool.id)} disabled={disabled} onChange={on => toggle(tool.id, on)} />)}
      </div>
      <Collapsible open={open} onOpenChange={setOpen} className="border-t">
        <CollapsibleTrigger className="group/more text-muted-foreground hover:text-foreground hover:bg-muted/60 focus-visible:ring-ring flex h-9 w-full min-w-0 cursor-pointer items-center gap-1.5 px-3 text-left text-[13px]/5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
          <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/more:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
          <span className="shrink-0">More tools</span>
          {chosenMore.length > 0 && (
            <span className="min-w-0 truncate font-normal">
              · <span className="font-mono text-xs">{chosenMore.join(", ")}</span>
            </span>
          )}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="divide-y border-t">
            {more.map(tool => <ToolRow key={tool.id} tool={tool} checked={value.includes(tool.id)} disabled={disabled} onChange={on => toggle(tool.id, on)} />)}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

function ToolRow({ tool, checked, disabled, onChange }: { tool: ToolInfo; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className={cn("hover:bg-muted/60 flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors", disabled && "pointer-events-none opacity-50")}>
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={on => onChange(on)} className="mt-0.5" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
        <span className="text-foreground font-mono text-[13px]/5 sm:w-28 sm:shrink-0">{tool.id}</span>
        <span className="text-muted-foreground text-[13px]/5">{tool.description}</span>
      </span>
    </label>
  );
}
