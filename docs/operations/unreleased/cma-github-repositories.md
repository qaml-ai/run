### v2: GitHub repositories in Claude Managed Agents sessions

The Claude Managed Agents compatibility API (`/anthropic/v1/sessions`) now takes `github_repository` session
resources (`url`, `authorization_token`, `mount_path`, `checkout`), with the vendor's shapes. They were a 400 before.

- The repository is cloned with git into the session's workspace at `mount_path` (default `/workspace/<repo>`), in the
  session's own sandbox, so the agent can commit, fetch and push. The clone starts when the session is created; a
  turn waits for it before the agent runs.
- A clone that fails is a `session.error` with the vendor's repository error types (`repository_clone_error`,
  `..._authentication_error`, `..._forbidden_error`, `..._not_found_error`, `..._checkout_error`) and
  `retry_status: retrying`; the turn goes on without the repository and the clone is tried again at the next turn.
- The token is sealed and never returned or put in the sandbox: the sandbox has a placeholder, and the egress gateway
  substitutes the token only on HTTPS requests to `github.com` and `api.github.com` (also inside git's Basic
  credentials).
- `POST /v1/sessions/{id}/resources/{resource_id}` with `authorization_token` rotates it; the next git request uses
  the new token. Deleting the resource or archiving the session deletes the token.
- A `limited` environment must allow `github.com` for the clone (Anthropic clones outside the sandbox's networking).
  A repository's `.claude/skills` are not loaded.

Rollout: the repository bindings are part of the VM's egress key and the clone is a new agent object method, so
while any object runs older code session creation or the turn is a 503 (nothing half-done). No config changes.
Details: `v2/docs/compat/anthropic-managed-agents.md` (GitHub repositories) and `v2/docs/CAMELFS_SECURITY.md`.
