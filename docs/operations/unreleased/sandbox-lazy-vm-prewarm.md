### Workers: lazy VM boot for swarms and `sandbox.prewarm`

Agents with the `bash` builtin no longer boot workspace VMs speculatively during bulk upserts, delegated child runs,
or concurrent swarm fan-outs, while single interactive agents keep fast first-bash prewarm.

- New per-agent and per-definition option `sandbox.prewarm`: `"auto"` (default), `"always"`, or `"never"`
  (`400 invalid_prewarm_mode` on invalid values).
- In `"auto"` mode:
  - Speculative `upsert` prewarms are skipped (eliminating wasted VMs on bulk `PUT /v2/agents/:key` and before a run
    arrives).
  - Speculative run-start prewarms are skipped for delegated and ephemeral swarm child workers (`delegate`,
    `spawn_agent`, `wf.run`, `wf.map`, `/v2/swarms`) and during concurrent tenant bursts (> 3 active busy agents on
    the tenant), while single/low-concurrency interactive agents continue to prewarm alongside their first model call.
  - Whenever any model stream begins emitting a `bash` tool call (`toolcall_start`), VM boot starts immediately in
    parallel with tool-argument streaming (zero wasted VMs).
  - Agents whose `builtinTools` excludes `bash` no longer prewarm a VM.
- Features that do not require a VM (model-only runs, `files` tools, `codemode` + `fs.*`, memory mounts, `run_files`,
  camelFS repo/branch ops, and `sandbox.services` before exec) stay at zero VMs. Documented in
  `docs/guides/computers.md`, `v2/docs/COLD_BOOT.md`, and `v2/docs/API_V2.md`.
