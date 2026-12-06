# Core dream jobs over memory stores and Claude Managed Agents dreams view

camelRun v2 generalizes dreaming (`v2/worker/src/dreams.ts` + `v2/worker/src/pi/dream-core.ts`) so consolidation can run as first-class asynchronous jobs over core memory stores, agents, and history stores in addition to per-agent `/workspace/MEMORY.md` passes (`POST /v2/agents/:idOrKey/dream` and `dreaming: { enabled, idleSeconds }`):

- Native v2 API under `/v2/dreams`: `POST /v2/dreams` (`inputs` supporting `memory_store`, `agents`, and `history_store`; `outputBehavior` supporting `create_new` and `update_existing`; optional `instructions` and `budgetUsd`), `GET /v2/dreams`, `GET /v2/dreams/:dreamId`, `POST /v2/dreams/:dreamId/cancel`, and `POST /v2/dreams/:dreamId/archive`.
- Claude Managed Agents compatibility view (`v2/worker/src/compat/anthropic/dreams.ts`) exposing `POST/GET /anthropic/v1/dreams`, `GET /anthropic/v1/dreams/:id`, `POST /anthropic/v1/dreams/:id/archive`, and `POST /anthropic/v1/dreams/:id/cancel` over the same core dream jobs.
- Rewrote `docs/guides/dreaming.md` for v2 (replacing the retired v1 dreaming API documentation).
