### Managed Agents: memory versions decode with the SDK's types

A memory version from `GET /anthropic/v1/memory_stores/:id/memory_versions` and its retrieve no longer carries
`redacted_by: null`. Anthropic's schema has the field absent until a redaction (the SDK types it as an actor, never
null), so a typed client reading it no longer sees a null where its types promise an actor. Found by the conformance
suite (`conformance/`).
