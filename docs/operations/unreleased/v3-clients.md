The SDKs and CLI now support the v3 REST API alongside v2. Use
`CamelRunV3` from `@camelai/run/v3`, the synchronous or asynchronous clients
in `camelai_run.v3`, or `camelrun v3 --help`. Agents hold defaults and sessions
keep history. Existing v2 agent IDs work as v3 session IDs. See
`docs/v3/migration.md` for examples.
