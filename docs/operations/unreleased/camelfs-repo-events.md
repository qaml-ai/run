### Signed webhooks for camelFS workspace events (`repo.checkpoint`, `repo.forked`, `repo.restored`)

Account webhooks (`POST /v2/webhooks`) now support three opt-in repository events delivered through the existing webhook envelope, `X-CamelRun-Signature` HMAC-SHA256 signing, SSRF validation, 10 s timeout, redirect block, and durable outbox retry pipeline (`v2/worker/src/webhooks.ts`, `v2/worker/src/tenant/cma-webhooks.ts`):

- **Opt-in only**: all three types are listed in `OPT_IN_WEBHOOK_EVENTS`. Endpoints subscribed to `*` or `[]` do not receive `repo.*` events unless they name them explicitly, preventing unexpected traffic on existing run and usage webhook receivers.
- **Event types**:
  - `repo.checkpoint`: durable commits on workspace repositories (`POST /v2/repos/:id/write`, Hosted MCP `write_file`, channel file attachments, agent file tools and `bash` checkpoints, and VM stop final sync). Empty initial repo creation, no-op commands (`changed: false`), bare ref moves (`POST /v2/repos/:id/refs`, `repo_checkpoint`), restores (which emit `repo.restored`), and internal non-workspace repos (memory stores, dreams, staged uploads) do not emit `repo.checkpoint`.
  - `repo.forked`: explicit repository forks (`POST /v2/repos/:id/fork`, `POST /v2/agents/:idOrKey/fork` with `forkRepo !== false`, delegated `forkRepo: true`). Ephemeral swarm scratch forks are excluded.
  - `repo.restored`: repository restores (`POST /v2/repos/:id/restore`, `repo_restore`).
- **Coalescing & durability**:
  - Because agent commands commit after every bash/file tool call, `repo.checkpoint` bursts are coalesced per `(lineage, ref)` in `CamelfsLineageDO` over a 5 s trailing window (`REPO_CHECKPOINT_COALESCE_MS`), bounded at 10 s max wait (`REPO_CHECKPOINT_COALESCE_MAX_WAIT_MS`) from the first commit in the window.
  - Outbox rows and monotonic per-lineage sequence numbers (`seq`) are written in the same SQLite `transactionSync` as the ref update (`writeOnRef`, `commitStagedDeltaLocked`, `restoreOnRef`) or repo creation (`createRepo`), and delivered asynchronously via `TenantDO.emitRepoEvents` (deduplicated by `repo_event_seen`) and `tenant_webhook_deliveries` so receivers never block or fail repository operations.

Config changes: None.
