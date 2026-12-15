import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { CaseResult } from "../../../v2/worker/src/evals/types";

export type ReplayPoint = { turn: number; atSeq: number; after: string };

export function ReplayTurnPicker({ points, value, onChange, disabled }: {
  points: ReplayPoint[]; value: string; onChange: (turn: string) => void; disabled?: boolean;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <Label htmlFor="replay-turn">Start at</Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id="replay-turn" className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {points.map(point => (
            <SelectItem key={point.atSeq} value={String(point.turn)}>Turn {point.turn} · after {point.after}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export const callNames = (calls: string[]) => calls.join(" → ") || "No calls";

export function failedTurn(trial: CaseResult) {
  if (trial.status === "pass" || trial.status === "completed") return;
  return trial.replay?.divergence?.turn ?? trial.graders.find(g => g.required && g.status === "fail" && g.turn)?.turn ?? trial.replay?.lastTurn;
}

export function TrialDetails({ trial }: { trial: CaseResult }) {
  const mismatch = trial.replay?.divergence;
  return (
    <>
      {trial.replay && <p className="text-muted-foreground font-mono">{callNames(trial.replay.calls)}</p>}
      {mismatch && <p>Turn {mismatch.turn} had no match. {mismatch.reason} Recorded calls · {callNames(mismatch.expected)}. Trial calls · {callNames(mismatch.actual)}.</p>}
      {trial.error && <p className="text-destructive">{trial.error.message}</p>}
      {trial.outputExcerpt && <p className="whitespace-pre-wrap">{trial.outputExcerpt}</p>}
    </>
  );
}
