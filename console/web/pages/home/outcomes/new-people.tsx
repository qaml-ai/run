import { TONES } from "@/components/obs/chart";
import { inlineLinkStyle } from "@/components/obs/inline-link";
import { Card } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatCount, formatPercent } from "@/lib/time-words";
import type { NewPeople as People } from "./data";

type Step = { key: "people" | "reached"; label: string; tip: string; color: string };

/** New people and how many of them reached a goal. A step opens their runs. */
export function NewPeople({ people, when, onOpen }: { people: People; when: string; onOpen: (reached: boolean) => void }) {
  const steps: Step[] = [
    { key: "people", label: "New people", tip: `Used one of your agents for the first time ${when}.`, color: TONES.ink },
    { key: "reached", label: "Reached a goal", tip: "Reached any of your goals at least once.", color: TONES.strong },
  ];
  return (
    <Card className="gap-0 px-5 py-3.5">
      {steps.map(step => {
        const n = people[step.key];
        const share = people.people ? n / people.people : 0;
        return (
          <div key={step.key} className="grid min-h-[38px] grid-cols-[170px_minmax(0,1fr)_104px] items-center gap-3.5">
            <Tooltip>
              <TooltipTrigger render={<span />} delay={150}
                className="w-fit cursor-default text-[13px]/[18px] underline decoration-placeholder decoration-dotted underline-offset-[3px]">
                {step.label}
              </TooltipTrigger>
              <TooltipContent side="top" align="start">{step.tip}</TooltipContent>
            </Tooltip>
            <div className="bg-border h-3.5" aria-hidden="true">
              <div className="h-full" style={{ width: `${share * 100}%`, background: step.color }} />
            </div>
            <span className="text-right text-[13px]/5 tabular-nums">
              <button type="button" onClick={() => onOpen(step.key === "reached")}
                aria-label={`${formatCount(n)} ${step.label.toLowerCase()}, show their runs`}
                className={inlineLinkStyle + " focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-offset-2"}>
                {formatCount(n)}
              </button>
              <span className="text-muted-foreground ml-1.5">{formatPercent(share)}</span>
            </span>
          </div>
        );
      })}
    </Card>
  );
}
