### Claude Managed Agents: a session's mounted files are listed with its files, at their sandbox path

A file mounted into a Managed Agents session (`/anthropic/v1`, `resources: [{ "type": "file", ... }]`) now behaves as
it does at Anthropic. A head-to-head retest against Anthropic on 2026-12-03 showed two differences, both fixed here:

- **The session's file list leaves out its inputs.** At Anthropic, mounting a file makes a session-scoped copy with
  a new id, and `GET /v1/files?scope_id=<session id>` lists it next to the session's outputs: the upload's
  `filename`, `mime_type` and `size_bytes`, `downloadable: false`, `expires_at: null`,
  `scope: { "type": "session", "id": <session id> }`. camelRun listed only outputs. It now makes the same copy, and
  the resource's `file_id` is the copy's id, as at Anthropic (before: the upload's id).
- **`mount_path` was the path the client sent.** For `mount_path: "/nested/source.txt"`, Anthropic returns
  `/mnt/session/uploads/nested/source.txt`, where the file is in the sandbox; camelRun returned `/nested/source.txt`.
  It now returns the sandbox path. Where the file is written does not change.

The copy is not downloadable (its content is a 400, as for the upload). It keeps the mounted bytes when the upload is
deleted, and can be mounted into another session. Sessions created before this change keep their old resources and
list no copies.

The Anthropic importer (`POST /anthropic/v1/_camelrun/import`) now reads Anthropic's real resource shape: a mounted file is
reported once, at its returned `mount_path` (it was prefixed with `/mnt/session/uploads` a second time), and the
session's copy of it is matched by id rather than by name.

See `v2/docs/compat/anthropic-managed-agents.md` (Files and session resources).

#### Config changes

None.
