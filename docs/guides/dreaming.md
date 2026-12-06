# Dreaming

Dreaming consolidates conversation transcripts and notes into durable long-term memory. camelRun v2 supports two dreaming modes sharing the same chunked consolidation engine (`dream-core.ts`, billed as `kind: "dream"`, capped at 8 chunks per pass):

1. **Per-agent workspace dreaming (`/workspace/MEMORY.md`)** — automatic on idle or triggered on demand via `POST /v2/agents/:idOrKey/dream`.
2. **Core dream jobs (`/v2/dreams`)** — asynchronous consolidation jobs that read core memory stores, agents, or history stores and write consolidated Markdown into a new or existing core memory store (also exposed as Claude Managed Agents `POST/GET /anthropic/v1/dreams`).

> **Note:** The legacy v1 `/v1/agents/{id}/dreaming` API (scheduled nightly volumes) was retired on 2026-11-21 (`410 V1_OPERATION_RETIRED`). Use the v2 APIs below.

## Per-agent workspace dreaming

Enable idle dreaming on any v2 agent by setting `dreaming` on `PUT /v2/agents/:key`:

```json
{
  "model": "camelrun/default",
  "builtins": ["files"],
  "dreaming": {
    "enabled": true,
    "idleSeconds": 3600
  }
}
```

When the agent has been idle for `idleSeconds` (default `3600`), its Durable Object alarm runs a consolidation pass that folds all verbatim history since the last checkpoint (including turns removed from active context by compaction) into `/workspace/MEMORY.md`, oldest first, in chunks sized to the model's context window.

You can trigger a pass manually at any time:

```sh
curl -X POST https://run.camelai.com/v2/agents/my-agent/dream \
  -H "Authorization: Bearer $CAMELRUN_API_KEY"
```

Once `/workspace/MEMORY.md` exists, agents with `files`, `bash`, or `codemode` receive a constant system-prompt hint naming it.

## Core dream jobs (`/v2/dreams`)

Dream jobs consolidate one or more core memory stores, agents, or history stores into a core memory store (`/MEMORY.md`).

```sh
curl -X POST https://run.camelai.com/v2/dreams \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "inputs": [
      { "type": "memory_store", "memoryStoreId": "memstore_01..." },
      { "type": "agents", "agentIds": ["agt_..."] }
    ],
    "model": "camelrun/default",
    "instructions": "Keep exact dates, preferences, and project decisions.",
    "outputBehavior": { "type": "create_new" },
    "budgetUsd": 0.50
  }'
```

- `POST /v2/dreams` — starts an async dream job (`status: "pending"`) and returns `{ dream }`.
- `GET /v2/dreams` — lists dreams newest first (`?limit=&after=&includeArchived=&status=`).
- `GET /v2/dreams/:dreamId` — polls status (`pending`, `running`, `completed`, `failed`, `canceled`), `outputs`, and token/cost `usage`.
- `POST /v2/dreams/:dreamId/cancel` — cancels a `pending` or `running` dream (idempotent on `canceled`; `400` on `completed`/`failed`).
- `POST /v2/dreams/:dreamId/archive` — hides a terminal dream from default listings (`400` on `pending`/`running`).

By default, `outputBehavior: { type: "create_new" }` creates a new core memory store (starting with copies of the input memory store's files) and writes consolidated `/MEMORY.md` there without altering the input store. Set `outputBehavior: { type: "update_existing" }` to write directly into the input (or specified) memory store.

For the full v2 API reference see [v2/docs/API_V2.md](../../v2/docs/API_V2.md).
