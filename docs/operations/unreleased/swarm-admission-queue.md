---
title: Workflow and swarm child fan-outs use the durable per-tenant admission queue
---

- Switched `startSwarmChildRun` (backing `wf.run`, `wf.map`, `/v2/swarms`, and `builtins: ["swarm"]` leader tools) to
  pass `admission: "queue"` directly to child `startRun` calls and wait via `waitForQueued: true`.
- Removed the caller-side `TenantDO.acquireSlot` pre-acquire and jittered backoff loop, saving one Durable Object
  subrequest per child and eliminating pre-acquire slot leaks on throws or cancellation.
- Verified with 40-item fan-outs at tenant busy-agent limit 5 (zero failures, zero leaked slots on completion and
  mid-flight cancellation).
