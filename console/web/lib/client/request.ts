import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, pollWhileVisible } from "../api";
import { waitingForUpdate } from "../updating";
import { api } from "./api";
import type { Poll } from "./types";

export { ApiError };
export const { isAnalyticsUnavailable } = api;

type Result<T> = { data?: T; error?: ApiError; loading: boolean };
type Read<Q, T> = (query: Q, signal?: AbortSignal) => Promise<T>;

/** Like useApi, also for POST reads and mapped results. Never show the previous filter's answer. */
export function useRead<Q, T>(read: Read<Q, T>, query: Q, { pollMs }: Poll = {}, enabled = true) {
  // Queries are plain values. A new object with the same fields is the same request.
  const key = JSON.stringify(query);
  const params = useMemo(() => query, [key]);
  const [result, setResult] = useState<Result<T> & { query: Q }>();
  const active = useRef<AbortController | null>(null);
  const started = useRef(0);
  const applied = useRef(0);
  const reload = useCallback(async () => {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || waitingForUpdate(signal)) return;
    const mine = ++started.current;
    try {
      const data = await read(params, signal);
      if (signal.aborted || mine < applied.current) return;
      applied.current = mine;
      setResult({ query: params, data, loading: false });
    } catch (caught) {
      if (signal.aborted || mine < applied.current) return;
      applied.current = mine;
      const error = caught instanceof ApiError ? caught : new ApiError(0, String(caught));
      setResult(old => ({ query: params, data: old?.query === params ? old?.data : undefined, error, loading: false }));
    }
  }, [read, params]);
  useEffect(() => {
    if (!enabled) return;
    const controller = active.current = new AbortController();
    void reload();
    const stop = pollMs ? pollWhileVisible(reload, pollMs) : undefined;
    return () => { controller.abort(); stop?.(); };
  }, [enabled, pollMs, reload]);
  const current = enabled && result?.query === params ? result : undefined;
  return { data: current?.data, error: current?.error, loading: enabled && !current, reload };
}
