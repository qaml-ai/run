### MCP server and webhook tool headers are sealed at rest

The headers you give an MCP server or a webhook tool (`Authorization: Bearer …`, `x-api-key`) are now stored
encrypted with the deployment's `VAULT_SECRET`, like provider keys, in agents, definitions and channels. They are
opened only for the request to the MCP server or webhook. Reads still return each header name with the value `***`,
and writing `***` back keeps the saved value. Nothing changes in the API.

Configs saved before are sealed the next time the agent runs, is read or is written; a definition or channel the next
time it is read or written. A header that can't be decrypted (for example after `VAULT_SECRET` changed) fails the
run or write that needs it with `tool_header_unsealable`, naming the server or tool and the header, never its value.
Set the header again to fix it.

#### Config changes

- New var `TOOL_HEADER_SEALING` (API Worker): `seal` (default) or `read`. `read` stores header values as given and
  still opens sealed ones. Upgrading a deployment from before sealing: deploy with `read` first, and remove it once
  that deploy is over 24 hours old (Durable Objects update deferred), so a rollback never meets values old code can't
  read. Production runs `read` for its first deploy.
- `VAULT_SECRET` now also seals MCP and webhook tool headers: without it, saving a header fails with
  `503 vault_secret_missing`, as a provider key does.
