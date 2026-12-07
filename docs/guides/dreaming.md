# Dreaming

Dreaming consolidates an agent's verbatim conversation history and memory store notes into durable, structured Markdown in a core memory store.

## Unified memory model

Every agent has an implicit default memory store (logical alias `agent:<agentId>`, backed by an ordinary `memstore_...` store), created lazily on first use:

- `/workspace/MEMORY.md` is a mounted view of `/MEMORY.md` in the agent's default memory store, not a separate source of truth.
- Agents with `files`, `bash`, or `codemode` read and edit `/workspace/MEMORY.md` with normal workspace tools; once `/MEMORY.md` exists, a prompt-cache-stable system prompt line tells the agent it is there.
- Agents that attach memory stores (`memoryStores` in `PUT /v2/agents/:key`, including `agent:<otherAgent>` or a `memstore_...` ID) also get `memory_list`, `memory_read`, `memory_write`, and `memory_delete`, sharing the same serialized write path as workspace mounts.
- Existing agents that already have a `/workspace/MEMORY.md` in their workspace repository import it idempotently into `/MEMORY.md` in their default store on first touch without losing content or consolidation cursors.
- Sharing memory between agents is done by attaching a store (`access: "read_only"` or `"read_write"`). Forked agents start with their own isolated snapshot rather than mutating the parent's default store.

## How a dream runs

Every dream — whether triggered by idle dreaming, `POST /v2/agents/:id/dream`, or `POST /v2/dreams` — runs the same consolidation runner with one sink type (`memory_store`) and one behavior:

1. **Branch:** creates a camelFS branch `refs/dreams/<dreamId>` from the target store's primary ref head (`baseCommit`). Live reads and writes against the store continue uninterrupted.
2. **Edit on branch:** paginates all unseen inputs (full verbatim agent transcripts including compacted turns and tool calls from `sessions` or `history_store` inputs, and all paginated notes from any `memory_store` input) in chunks sized to the model window, committing edits onto `refs/dreams/<dreamId>`. Multi-file output (topic/wiki pages, linked index, gap filling, and pruning) is supported alongside `/MEMORY.md`.
3. **Merge back:** acquires the store branch lock only for the three-way diff and commit, merges clean changes back into the target store, records immutable memory versions attributed to `dream:<dreamId>`, advances watermarks (`dream_consolidated_through`), and syncs `/workspace/MEMORY.md` when mounted.
4. **Conflict resolution:** if a file was edited on both the live store and the dream branch while consolidation ran, the lock is released immediately, the dreamer reads `base`, `main`, and `dream` to write the merged resolution onto the branch, and the merge retries (bounded to 3 conflict-resolution rounds, failing with `dream_merge_conflict` if contention persists).

The branch ref (`refs/dreams/<dreamId>`), `baseCommit`, `dreamHead`, and `mergeCommit` remain as an audit trail alongside the store's memory versions.

## Durability, unread work, and billing

Dream jobs execute as checkpointed `AgentDO` alarm jobs (`dream_jobs` and `dream_chunks` in SQLite) — never inside Worker or DO `waitUntil`. Each pass processes up to 8 chunks (`DREAM_MAX_CHUNKS = 8`, a wall-clock bound per pass) and may also stop early once `budgetUsd` is reached. Because `budgetUsd` is checked after a chunk commits, every pass always completes and merges at least 1 chunk (making forward progress even if a single chunk costs more than `budgetUsd`).

Watermarks (`dream_consolidated_through` and `core.dream_watermark`) are computed per chunk and advance **only** through chunks that actually merged into the target store. Failed or cancelled dreams advance nothing. When unread work remains, the job completes with:

- `remaining: true`
- `stopReason`: `"completed"` | `"budget"` | `"chunk_cap"`
- `unprocessedChunks`: number of planned/overflow chunks left unread
- `unreadSessions`: number of distinct source sessions/agents with unread turns
- `unreadNotes`: number of source memory-store notes left unread

These fields appear on `GET /v2/dreams/:dreamId`, the `POST /v2/agents/:id/dream` response, and the `dream_completed` event (and thinly as snake_case on the Managed Agents `/anthropic/v1/dreams` view). For idle dreaming (`agent_idle`), `last_dreamed_seq` advances only to the merged watermark rather than the latest message seq; when `remaining` is `true`, the agent arms a cooldown of `idleSeconds` before queueing the follow-up pass so unread work is picked up automatically without a tight loop.

Each chunk records its usage synchronously into the `AgentDO` settlement outbox with deterministic `refId` `dream:<dreamId>:<chunkIndex>` (`kind: "dream"`, `responseCount: 0`), persists the model response alongside `status = 'billed'` before the branch write so mid-chunk restarts neither skip a chunk nor double-bill, and pre-arms the retry alarm before delivery.

## Triggering dreams

### Idle dreaming

Configure per-agent idle dreaming on `PUT /v2/agents/:key`:

```json
{
  "dreaming": {
    "enabled": true,
    "idleSeconds": 3600,
    "instructions": "Keep user preferences, project decisions, and verified rules.",
    "budgetUsd": 0.5
  }
}
```

When the agent has been idle for `idleSeconds` with new messages since the last pass, the `camelrun:dream` alarm enqueues a checkpointed dream job targeting the agent's default memory store.

### Manual agent dream

Trigger an immediate consolidation pass for one agent:

```sh
curl -X POST https://run.camelai.com/v2/agents/my-agent/dream \
  -H "Authorization: Bearer $CAMELRUN_API_KEY"
```

Returns `{ ok, path, commit, summary, chunks, consolidatedThrough, remaining, unprocessedChunks, unreadSessions, unreadNotes, stopReason, dreamId, storeId }`.

### Explicit dream jobs (`/v2/dreams`)

Run custom consolidation jobs over any combination of memory stores and agent transcripts:

- `POST /v2/dreams`: `{ inputs, targetStoreId?, agentId?, model?, instructions?, budgetUsd? }` (`201` `{ dream }`, status `pending`)
  - `inputs`: array of `{ type: "memory_store", memoryStoreId }`, `{ type: "history_store", historyStoreId }`, and/or `{ type: "sessions", agentIds }` (or `{ type: "agent", agentId }`).
  - `targetStoreId`: concrete `memstore_...` ID or `agent:<idOrKey>` alias; defaults to `agentId`'s default store or the first `memory_store` input.
- `GET /v2/dreams`: list jobs (`?limit=&after=&includeArchived=&statuses=&createdGt=&createdLt=&createdGte=&createdLte=`).
- `GET /v2/dreams/:dreamId`: inspect job status (`pending`, `running`, `completed`, `failed`, `cancelled`), audit trail (`branchRef`, `baseCommit`, `dreamHead`, `mergeCommit`), watermarks, and token/USD usage.
- `POST /v2/dreams/:dreamId/cancel`: cancel a `pending` or `running` job (moves to `cancelled`; idempotent).
- `POST /v2/dreams/:dreamId/archive`: archive a terminal (`completed`, `failed`, `cancelled`) job.

See `v2/docs/API_V2.md` for the full v2 API reference.
