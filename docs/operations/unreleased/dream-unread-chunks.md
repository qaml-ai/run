### Fix dream watermark advancement on partial passes and report unread work

- Dream consolidation now tracks cumulative per-chunk watermarks on `dream_chunks` and advances `dream_consolidated_through`, `core.dream_watermark`, and idle `last_dreamed_seq` strictly through chunks that committed and merged into the target store. Stopping early at `budgetUsd` or `DREAM_MAX_CHUNKS` no longer skips unread chunks.
- `GET /v2/dreams/:id`, `POST /v2/agents/:id/dream`, the `dream_completed` event, and the Managed Agents `/anthropic/v1/dreams` view now report `remaining`, `unprocessedChunks`, `unreadSessions`, `unreadNotes`, and `stopReason` (`completed` | `budget` | `chunk_cap`).
- Idle dreaming automatically picks up remaining unread work on its next pass after an `idleSeconds` cooldown (preventing tight loops while guaranteeing at least 1 chunk of forward progress per pass).
- Mid-chunk checkpointing now persists `status = 'billed'` and `response_text` before the branch write so an `AgentDO` restart between billing and `cfs.write` resumes without double-billing or skipping the chunk.
