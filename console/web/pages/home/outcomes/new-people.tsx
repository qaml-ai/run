import { TONES } from "@/components/obs/chart";
import { InlineLink } from "@/components/obs/inline-link";
import { Card } from "@/components/ui/card";
import { formatCount, formatPercent } from "@/lib/time-words";
import type { NewPeople as People } from "./data";

/** One sentence: of the people new in this range, how many reached a goal. Each count opens their runs. */
export function NewPeople({ people, when, onOpen }: { people: People; when: string; onOpen: (reached: boolean) => void }) {
  const share = people.people ? people.reached / people.people : 0;
  const all = <InlineLink onClick={() => onOpen(false)}>{formatCount(people.people)}</InlineLink>;
  const reached = <InlineLink onClick={() => onOpen(true)}>{formatCount(people.reached)}</InlineLink>;
  const whom = people.people === 1 ? "person who was new" : "people who were new";
  return (
    <Card className="gap-3 px-5 py-4">
      <p className="text-sm/5">
        {people.reached
          ? <>{reached} of the {all} {whom} {when} reached a goal <span className="text-muted-foreground">({formatPercent(share)})</span>.</>
          : <>None of the {all} {whom} {when} reached a goal yet.</>}
      </p>
      <div className="bg-border h-2" aria-hidden="true">
        <div className="h-full" style={{ width: `${share * 100}%`, background: TONES.strong }} />
      </div>
    </Card>
  );
}
