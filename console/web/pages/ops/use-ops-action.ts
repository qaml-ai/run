import { useState } from "react";

export function useOpsAction<Kind>(clearStatus: () => void, showError: (message: string) => void) {
  const [busy, setBusy] = useState<Kind | null>(null);

  async function run(kind: Kind, action: () => Promise<void>, fallback: string) {
    setBusy(kind);
    clearStatus();
    try {
      await action();
    } catch (error) {
      showError(error instanceof Error ? error.message : fallback);
    } finally {
      setBusy(null);
    }
  }

  return { busy, run };
}
