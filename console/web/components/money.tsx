import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatUsd, formatUsdPrecise } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Money in a row or a breakdown: mono, tabular. */
export const Money = ({ usd }: { usd: number | null | undefined }) => <span className="font-mono tabular-nums">{formatUsd(usd)}</span>;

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
