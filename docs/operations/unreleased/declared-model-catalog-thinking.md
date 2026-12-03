### Declared Claude ids keep the catalog's thinking settings

A model a tenant declares on its provider record (`models` on `PUT /v2/providers/:provider`) was called with no
thinking metadata. For a reasoning model with no thinking level, pi-ai then sent `thinking: {type: "disabled"}`, which
Claude Opus 5.5, Sonnet 5.5 and Fable 5.1 refuse with a 400. Bedrock GovCloud ids (`us-gov.anthropic.claude-opus-5-5`)
hit this: pi-ai's Bedrock catalog does not list them, so tenants have to declare them.

A declared id that ends in a known Anthropic catalog id after a `.` or `/` now takes that entry's thinking-level map,
and its `reasoning` and image `input` when the declaration leaves them out. On `amazon-bedrock` the entry is Bedrock's
own `anthropic.<id>`, so a GovCloud id sends exactly the request body the commercial `us.anthropic.<id>` sends: no
`thinking` field when no level is set. What the tenant declares still wins, and a declared model is still never
priced from the catalog. `GET /v2/models` lists the inherited `reasoning` and `input`. Any other declared id is
unchanged. No config changes.
