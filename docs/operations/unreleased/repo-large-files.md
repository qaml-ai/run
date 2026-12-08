### Repos: files up to 500 MiB through the repo API

`POST /v2/repos/:id/write` failed for files over about 24 MiB with "Serialized RPC arguments or return values are
limited to 32MiB" (the write reaches the repo's Durable Object in one RPC, which Workers caps at 32 MiB), and a body
over about 100 MB failed with "Memory limit would be exceeded before EOF".

- New: `PUT /v2/repos/:id/blobs/:hash` streams one file of up to 500 MiB into storage, hashed on the way; the write
  then names it with `{ "path", "blob": "<hash>" }`. A running sandbox of the write's holder fetches the file itself.
- `GET /v2/repos/:id/files` reads a file over 32 MiB in ranges of at most 8 MiB (`offset`, `limit`, answered as
  base64), straight from storage, and says so when asked for the whole file.
- A JSON write over 32 MiB is refused at once with `413 request_too_large` and the way to send large files.
- Needs the new camelFS container image for writes into a running sandbox; a sandbox still on the old image answers
  `503 sandbox_update_pending` until it next stops. No config change.
