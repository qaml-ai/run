import { useAtom } from "@effect/atom-react";
import { Effect, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback, useEffect, useMemo } from "react";
import { api } from "@/lib/api";
import { consoleRuntime, request } from "@/lib/effect-runtime";
import { opsUrl } from "@/lib/ops";

function useQueryAtom<T>(load: (signal: AbortSignal) => Promise<T>, { refresh, enabled = true }: { refresh?: number; enabled?: boolean }) {
  const query = useMemo(() => consoleRuntime.fn<void>()(() => Effect.tryPromise({ try: load, catch: error => error })), [load, refresh]);
  const [result, read] = useAtom(query);
  useEffect(() => {
    if (!enabled) return;
    read(undefined);
    return () => read(Atom.Reset);
  }, [enabled, read]);
  return result;
}

export function useConsoleRead<T>(path: string | undefined) {
  const load = useCallback(async (signal: AbortSignal) => path ? api<T>(path, { signal }) : undefined, [path]);
  const result = useQueryAtom(load, { enabled: !!path });
  const error = Option.getOrUndefined(AsyncResult.error(result)) as Error | undefined;
  return { data: Option.getOrUndefined(AsyncResult.value(result)), error: error?.message };
}

export function useOpsQuery<T>(path: string, refresh: number, body?: object) {
  const load = useCallback((signal: AbortSignal) =>
    request<T>(opsUrl(path), { body, cache: "no-store", response: "json", signal }).then(({ value }) => value), [path, body]);
  return useQueryAtom(load, { refresh });
}
