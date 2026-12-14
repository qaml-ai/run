`GET /v2/version` now reports the API Worker's build commit even after a secret change or a deploy without a tag.

Config changes: builds outside a Git checkout or Git archive can set `CAMELRUN_COMMIT` to the full commit SHA. The production API build requires a commit.
