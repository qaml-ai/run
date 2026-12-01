import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatDateTime, formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * "2h ago" in lists, with the exact time ("Nov 30, 10:16 PM") in a tooltip after a short rest, and for screen readers.
 * An empty value shows "–".
 */
export function RelativeTime({ value, now, className }: { value: number | null | undefined; now?: number; className?: string }) {
  if (!value) return <span className={cn("text-muted-foreground", className)}>–</span>;
  const exact = formatDateTime(value, now);
  return (
    <Tooltip>
      <TooltipTrigger
        delay={300}
        render={<time dateTime={new Date(value).toISOString()} />}
        className={cn("cursor-default whitespace-nowrap tabular-nums", className)}
      >
        <span aria-hidden="true">{formatRelative(value, now)}</span>
        <span className="sr-only">{exact}</span>
      </TooltipTrigger>
      <TooltipContent side="top">{exact}</TooltipContent>
    </Tooltip>
  );
}
