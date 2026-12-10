### Short-lived repository-scoped tokens for camelFS

camelFS now supports short-lived, revocable bearer tokens (`cr_repo_...`) scoped to a single
repository in `read` or `write` mode so CI jobs, sandboxes, and local tools can read or write one
workspace without holding a tenant API key.

- **Minting and management**: tenant API keys with `repo:write` can mint
  (`POST /v2/repos/:repoId/tokens` with `mode`, optional `ttlSeconds` from 60 to 86400 defaulting
  to 3600, and optional `label`), list metadata (`GET /v2/repos/:repoId/tokens`), and revoke
  (`DELETE /v2/repos/:repoId/tokens/:tokenId`). Agent, OAuth, and repository tokens are refused.
- **Storage and limits**: only the SHA-256 hash is stored in `TenantDO` SQLite; the raw token is
  returned once at mint. Repositories allow up to 100 active tokens (`repo_token_limit`), delete all
  tokens when the repository is deleted, and purge expired tokens lazily and via scheduled sweep.
- **Default-deny authorization**: `read` tokens reach single-repo read routes (`GET`, `files`,
  `read-all`, `ls`, `grep`, `history`, `diff`); `write` tokens additionally reach `blobs`, `write`,
  `refs`, `lease`, and `restore` for their own repository only. Listing, creating, deleting, or
  forking repositories, managing tokens, Hosted MCP, and all non-repo routes return `403`.
  Details are documented in `v2/docs/API_V2.md`.
