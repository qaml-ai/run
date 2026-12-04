import { useState } from "react";

/** State for a mutation whose caller owns validation and what happens on success. */
export function useAsyncAction({ formatError = error => (error as Error).message, holdOnSuccess = false }: {
  formatError?: (error: unknown) => string;
  holdOnSuccess?: boolean;
} = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function run(action: () => Promise<unknown>, onError: (message: string) => void = setError) {
    setBusy(true);
    setError(undefined);
    let succeeded = false;
    try {
      await action();
      succeeded = true;
    } catch (caught) {
      onError(formatError(caught));
    } finally {
      if (!holdOnSuccess || !succeeded) setBusy(false);
    }
  }

  return { busy, error, setError, run };
}
