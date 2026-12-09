# Verify step survives deploys and Durable Object restarts

- A run's `verify` step (`v2/worker/src/pi/engine-verify.ts`) no longer immediately fails with `verify_interrupted` when `AgentDO` restarts mid-verify (such as during a Worker deploy or isolate eviction).
- On restart, if the verify step never recorded a terminal result, `AgentDO` wakes via a durable recovery alarm (`camelrun:verify_active`) or on the next request and resumes/retries it up to 3 total attempts (`MAX_VERIFY_ATTEMPTS`), passing a deterministic `execId` (`verify:<runId>`) to `CamelfsLineageDO`.
- `CamelfsLineageDO.execVm` coalesces concurrent in-flight retries for the same `(vmId, execId)` alongside its existing `exec_receipts` cache, and `AgentDO` commits the terminal `verification_json`, captured VM billing, and `run_verification` event in one SQLite transaction so a verify step never double-runs on a live lineage, never double-reports, and never double-bills.
- Non-idempotent agent tool call semantics are unchanged. Only if the agent keeps restarting across all 3 attempts does the verify step end as `verify_interrupted`.
- `RunVerification` adds an optional `attempts` field reporting how many attempts the verify step took.
- Config changes: none.
