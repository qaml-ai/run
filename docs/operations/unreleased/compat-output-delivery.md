### Compatibility APIs: immutable OpenAI artifacts, Managed Agents output files, `/workspace` in the shell

Both compatibility APIs now deliver the files an agent produces the way their vendors do.

**OpenAI Agents API (`/openai/v1`).** Session artifacts are immutable snapshots of `/workspace/outputs`. When a turn
ends, each file under `/workspace/outputs` that the turn changed becomes an artifact. Its bytes are read from the
workspace commit the turn ended at. An artifact id (`artifact_` and 64 hex digits) is bound to the turn, the path and
the content hash. Overwriting the file in a later turn publishes a new artifact, and the earlier id keeps downloading
the earlier bytes. Before this change, an artifact id was an address for a turn and a path, so an overwrite changed
what an old id downloaded. Every file a turn changed was also listed, scratch files outside the output directory
included. Now nothing outside `/workspace/outputs` is an artifact. `path` is the absolute path, as at OpenAI. The list
takes `limit`, `after`, `order` and `environment_id`. Artifact ids of the old form (`art_…`) are no longer valid. See
`v2/docs/compat/openai-agents.md` (Artifacts).

**Claude Managed Agents API (`/anthropic/v1`).** Every session's sandbox has `/mnt/session`, which links to the
workspace's `mnt/session/`. `/mnt/session/outputs/` is a writable directory there, and mounted files are at their
Managed Agents path, `/mnt/session/uploads/…`. Files the agent writes under `/mnt/session/outputs/` are listed by
`GET /v1/files?scope_id=<session id>` as session-scoped files, with `downloadable: true`, and download from
`GET /v1/files/<id>/content`. Each listed file is one committed version: writing the path again adds a new file, and
the old id keeps its bytes. Before this change `/mnt/session` did not exist, and output files were never listed.
Output files are read-only in a `camelrun.workspace = read_only` environment. See
`v2/docs/compat/anthropic-managed-agents.md` (The session directory and output files).

**`/workspace` in the sandbox.** `/workspace` is now the workspace root in `bash` too: the sandbox links it to the
VM's workspace mount. Absolute paths such as `/workspace/fixture.txt` (an OpenAI inline environment file) and
`cd /workspace` work for every agent, as they already did in the file tools. Before this change only relative paths
worked in the shell, because `/workspace` did not exist there. A read-only workspace stays read-only through the link.

**Native API.** `/v2` agents take `workspace: { sessionDir: true }`, which gives the sandbox the same `/mnt/session`.

#### Config changes

No new environment variable, secret or binding.

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| Daemon protocol 6 | `camelfsd/Dockerfile.cf-container` image | Required | Built with the Worker | Deploy the Worker and the container image together. A container whose daemon reports another protocol is replaced before use, warm-pool containers included, so the first boots after the deploy are cold |
| Sandbox policy version 3 | `AgentDO` code | Automatic | n/a | A config with `workspace.sessionDir` needs an agent object on the new code. During a rollout an object still on old code is refused with `503 sandbox_policy_unconfirmed`, and the call should be retried |
| `oai.artifact`, `oai.artifact_turn`, `cma.file_deleted` | `compat_docs` namespaces in `TenantDO` | Automatic | Empty | Written on first use |
