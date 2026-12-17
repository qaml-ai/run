import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatUsd, formatUsdPrecise } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * The face for a dollar amount. In the new console (the preview) money reads like every other number: Figtree with
 * tabular figures, and Geist Mono stays for identifiers. Outside it, mono as it always was, so that console looks the
 * same. Amount inputs use it too.
 */
export const MONEY = "font-mono preview:font-sans tabular-nums";

/** Money in a row, a breakdown or a sentence, in the money face. */
export function Money({ usd, className }: { usd: number | null | undefined; className?: string }) {
  return <span className={cn(MONEY, className)}>{formatUsd(usd)}</span>;
}

/** Two decimals, with the exact figure in a tooltip when rounding hides it. */
export function PreciseMoney({ usd, className }: { usd: number; className?: string }) {
  const short = formatUsd(usd);
  const exact = formatUsdPrecise(usd);
  if (short === exact) return className ? <span className={className}>{short}</span> : <>{short}</>;
  return (
    <Tooltip>
      <TooltipTrigger delay={300} render={<span />} className={cn("cursor-default", className)}>{short}</TooltipTrigger>
      <TooltipContent side="top">{exact}</TooltipContent>
    </Tooltip>
  );
}
