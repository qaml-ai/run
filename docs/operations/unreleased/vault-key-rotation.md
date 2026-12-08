### The vault sealing key can be rotated

`VAULT_SECRET`, the key that seals stored customer secrets (provider keys, channel and webhook secrets, vault
credentials, tool headers and the rest), can now be replaced without making anything unreadable. A Worker can hold a
second key, `VAULT_SECRET_NEXT`, and `VAULT_SEAL_KEY=next` makes it seal new values with that key, in formats that
carry the key's id (`v2.<id>.`, `b2.<id>.`, `crsh1.<id>.`). Values are opened with the key their id names, or, for the
formats without an id, with whichever configured key fits. An operator sweep re-seals every stored value under the
new key, and then the new key becomes `VAULT_SECRET`.

- With only `VAULT_SECRET` set, nothing changes: values are sealed byte for byte as before.
- Consent CSRF tokens and signed media URLs are signed with the sealing key and accepted under either key.
- AgentCore access-key ids can be tagged with their own secret, `AGENTCORE_KEY_ID_SECRET`, so they survive later
  vault rotations. Ids tagged under a vault key stop working when that key is removed.
- Operator API: `POST /v2/admin/vault-reseal`; driver: `v2/scripts/vault-reseal.mjs`; runbook:
  `docs/operations/vault-key-rotation.md`. A step that writes names the key id it expects to seal with, and an
  object that seals with another refuses before it writes (`vault_sealing_key_mismatch`). The driver's `run` and
  `verify` need `--expect-sealing <key id>`, refuse on any status warning, and fail when a namespace lists no objects
  or falls below the baseline the first `dry-run` recorded.
- A parked MCP input that resumes after the key that sealed its saved state is gone fails that tool call with a
  clear error; the run continues.
- Config changes: new optional secret `VAULT_SECRET_NEXT` and optional var `VAULT_SEAL_KEY` (`current` or `next`) on
  the API, tenant and camelFS Workers; new optional secret `AGENTCORE_KEY_ID_SECRET` on the API Worker.
