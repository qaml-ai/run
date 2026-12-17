import type { ConfigChange } from "@/lib/config-changes";

export type ConfigMarkersProps = {
  changes: ConfigChange[];
  days: string[];
  onCompare: (change: ConfigChange) => void;
};

/** PR 5 (Agents) will place comparison diamonds under the matching days on a category axis. */
export function ConfigMarkers({ changes, days, onCompare }: ConfigMarkersProps) {
  return null;
}
