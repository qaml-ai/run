/**
 * A DurableTaskDO (worker/src/lib/durable-task-do.ts) for fixtures: it counts every step attempt and can be evicted
 * (`ctx.abort`) just before a chosen step's next attempt runs, as a deploy or a crash would. The counts are module
 * state, which outlives the aborted object (the isolate stays), so a test can tell a step that ran again from one
 * whose stored result was returned.
 */
import { DurableTaskDO, type DurableTaskAttempt } from "../../worker/src/lib/durable-task-do.ts";

/** Step attempts begun (their times), by `<task>/<instance>/<step>`. */
const attempts = new Map<string, number[]>();
/** One eviction per instance, just before the named step's next attempt. */
const evictAt = new Map<string, string>();
const evictions = new Map<string, number>();

export class EvictableDurableTaskDO<E = unknown> extends DurableTaskDO<E> {
  protected override async beforeAttempt(a: DurableTaskAttempt): Promise<void> {
    const key = `${a.task}/${a.instanceId}/${a.step}`;
    attempts.set(key, [...(attempts.get(key) ?? []), Date.now()]);
    const instance = `${a.task}/${a.instanceId}`;
    if (evictAt.get(instance) === a.step) {
      evictAt.delete(instance);
      evictions.set(instance, (evictions.get(instance) ?? 0) + 1);
      this.ctx.abort("simulated eviction");
    }
  }
}

/** Evict instance `task/id` as step `step` next begins an attempt. */
export function evictBeforeStep(task: string, id: string, step: string): void {
  evictAt.set(`${task}/${id}`, step);
}

/** Each step's attempt times for instance `task/id`, by step name. */
export function stepAttempts(task: string, id: string): Record<string, number[]> {
  const prefix = `${task}/${id}/`;
  return Object.fromEntries([...attempts].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
}

export function evictionCount(task: string, id: string): number {
  return evictions.get(`${task}/${id}`) ?? 0;
}
