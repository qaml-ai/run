### Platform charges are never dropped

Every charge an agent owes (a run on any terminal branch, a stand-alone compaction, a dream) is now written as a "charge owed" row in the agent's own storage, in the same transaction that makes the run terminal, and delivered to the tenant's ledger from there. A delivery that fails is retried by the agent's periodic job with backoff until the ledger acknowledges it; the ledger records one row per charge id, so a retry never charges twice. Voice calls keep their persisted charge until the ledger acknowledges it and retry it from their alarm.

`POST /v2/speech` is billed on the platform key (per input character, at the OpenAI list price for the model) and returns `502 speech_failed` when the upstream synthesis fails instead of a silent clip. Tenants on their own OpenAI key are metered, not charged.

`POST /v2/transcriptions`, `POST /v2/images`, `POST /v2/speech`, `POST /v2/decisions`, `POST /v2/runs` and `POST /v2/runs/text` return `503 settlement_failed` when the charge could not be recorded after three attempts; the result is not returned unbilled.
