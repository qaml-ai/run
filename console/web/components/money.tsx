import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatUsd, formatUsdPrecise } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Dollar amounts and inputs use Figtree with tabular figures. */
export const MONEY = "font-sans tabular-nums";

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
