### OpenAI Agents API: `user_data` files cannot be downloaded, as at OpenAI

`GET /openai/v1/files/{id}/content` of a file uploaded with `purpose: "user_data"` now returns OpenAI's own error
instead of the bytes. A head-to-head retest against OpenAI on 2026-12-03 showed that OpenAI refuses these downloads
and camelRun allowed them. The response is HTTP 400 with:

```json
{ "error": { "message": "Not allowed to download files of purpose: user_data", "type": "invalid_request_error", "code": null, "param": null } }
```

The official SDKs raise `BadRequestError` for it. The file itself is unchanged: it can be retrieved, listed and
deleted, and it still works as an agent input (`environment.files`, `input_image`). Downloads OpenAI allows keep
working: files of other purposes (`vision`, `assistants`) and session artifacts
(`/agents/sessions/{id}/artifacts/{id}/content`).

See `v2/docs/compat/openai-agents.md` (Files API).

#### Config changes

None.
