export type ActivityGridProps = {
  days: { date: string /* YYYY-MM-DD local */; runs: number; failed: number }[];
  span: "year" | "6-months";
  onPickDay?: (date: string) => void;
  label: string;
};

/** PR 5 (Agents) will show daily runs and failures for an agent or session. */
export function ActivityGrid({ days, span, onPickDay, label }: ActivityGridProps) {
  return null;
}
