import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

/**
 * A stand-in for pi's `ToolExecutionApi` that keeps what a parking tool uses: memos, signals, the wake and the
 * checkpoint. `runParked` runs a tool the way pi does: a `sleep` park ends the call, the test delivers (or expires)
 * the signal, and `execute()` runs again with `wake` and `checkpoint` set.
 */
export interface SignalTokenLike {
  readonly name: string;
}

type SignalState = { kind: "value"; value: unknown } | { kind: "expired" };

export class FakeToolRuntime {
  readonly memos = new Map<string, unknown>();
  readonly signals = new Map<string, SignalState>();
  wake: { reason: string } | undefined;
  checkpoint: unknown;
  clock = 1_000_000;
  readonly parks: Array<Record<string, unknown>> = [];

  readonly taskId: number;
  constructor(taskId = 7) {
    this.taskId = taskId;
  }

  api() {
    const rt = this;
    return {
      taskId: rt.taskId,
      conversationId: 1,
      callId: `call_${rt.taskId}`,
      get wake() {
        return rt.wake;
      },
      get checkpoint() {
        return rt.checkpoint;
      },
      now: () => rt.clock,
      memo(name: string, ...rest: unknown[]) {
        if (rest.length >= 2) {
          if (!rt.memos.has(name)) rt.memos.set(name, rest[0]);
          return Promise.resolve(rt.memos.get(name));
        }
        return Promise.resolve(rt.memos.get(name));
      },
      readSignal(token: SignalTokenLike, key: string) {
        return Promise.resolve(rt.signals.get(`${token.name}\0${key}`));
      },
    } as never;
  }

  deliver(token: SignalTokenLike, key: string, value: unknown) {
    const id = `${token.name}\0${key}`;
    if (!this.signals.has(id)) this.signals.set(id, { kind: "value", value });
  }

  expire(token: SignalTokenLike, key: string) {
    this.signals.set(`${token.name}\0${key}`, { kind: "expired" });
  }
}

interface ParkingTool {
  execute(args: never, api: never, context: never): Promise<unknown>;
  cancel?(args: never, api: never, context: never): Promise<unknown>;
}

export interface ParkResult {
  kind: "sleep";
  checkpoint?: JsonValue;
  until?: number;
  signals?: Array<{ signal: string; key: string }>;
}

/** Runs `tool` until it returns a result, calling `onPark` for each park (which should deliver or expire a signal). */
export async function runParked(
  tool: ParkingTool,
  args: Record<string, unknown>,
  rt: FakeToolRuntime,
  onPark: (park: ParkResult, rt: FakeToolRuntime) => void | Promise<void> = () => {},
  maxParks = 3,
): Promise<Record<string, unknown>> {
  for (let i = 0; i <= maxParks; i++) {
    const res = (await tool.execute(args as never, rt.api(), BACKGROUND_CONTEXT as never)) as Record<string, unknown>;
    if (res?.kind !== "sleep") return res;
    const park = res as unknown as ParkResult;
    rt.parks.push(res);
    await onPark(park, rt);
    rt.checkpoint = park.checkpoint;
    rt.wake = { reason: "woken" };
  }
  throw new Error("tool parked too many times");
}

/** Run once without waking: the park, or the result. */
export async function runOnce(tool: ParkingTool, args: Record<string, unknown>, rt: FakeToolRuntime) {
  return (await tool.execute(args as never, rt.api(), BACKGROUND_CONTEXT as never)) as Record<string, unknown>;
}
