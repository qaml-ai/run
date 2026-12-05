/**
 * A value built on its first use instead of at module load. Every cold isolate runs each loaded module's top level
 * before its first request (v2/docs/COLD_BOOT.md): a zod schema built there costs startup CPU on every isolate,
 * whether or not the isolate ever validates with it (docs/perf/worker-profile-2026-12-05.md).
 */
export function lazy<T>(build: () => T): () => T {
  let built = false;
  let value: T;
  return () => {
    if (!built) {
      value = build();
      built = true;
    }
    return value;
  };
}
