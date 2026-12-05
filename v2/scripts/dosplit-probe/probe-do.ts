// The probe Durable Object of the DO script-split measurement (docs/perf/do-script-split-2026-12-05.md): reports
// whether this call is the isolate's first (a cold isolate) and the instance's first (a fresh activation).
import { DurableObject } from "cloudflare:workers";

let isolateCalls = 0;

export class ProbeDO extends DurableObject {
  private calls = 0;
  ping(): { isolateFirst: boolean; instanceFirst: boolean } {
    return { isolateFirst: ++isolateCalls === 1, instanceFirst: ++this.calls === 1 };
  }
}
