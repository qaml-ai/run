# Signup abuse operations

The `/ops` dashboard, `/ops/api` proxy and `/ops/mcp` share the existing operator authorization check.
No new operator credential is introduced. Browser mutations require the same-origin
`X-Agent-Runtime-Console: 1` header; the dashboard sends it. The backend requires its existing admin key.
Only the authenticated ingress supplies `X-Ops-Viewer` for browser and OAuth clients.

## Inspect an account

Open an account from an ops report. **Signup and abuse controls** shows its email verification state,
provider, quota exemption, UTC daily run and VM usage, stored R2 bytes, suspension reason and recorded history.
The backend report is `GET /v2/admin/ops/account?tenant=<tenantId>&days=30`.
Live account state is under `account.abuse`; historical-only accounts omit this field.

`eligible` says whether new-account quotas currently apply. Paying, operator, staff and older accounts retain
visibility without receiving new-account quotas. Unverified password status is recorded for the future email
verification flow; it does not prevent existing password accounts from signing in.

## Restore access or raise a quota

Use **Unsuspend** with a reason after reviewing the anomaly. This restores admission and preserves the account's
stored data. It does not restart stopped VMs or reset usage. An account at its daily quota also needs a quota
increase or the next UTC day before it can start more work.

`POST /v2/admin/ops/account/unsuspend`:

```json
{ "tenantId": "tnt_example", "reason": "Reviewed the workload with the account owner" }
```

Use **Raise quota** to set one or more account-specific values. Values are whole numbers and may only increase.
VM quota is minutes per UTC day; run quota is admissions per UTC day; R2 quota is stored bytes.
The service records the operator and the new values.

`POST /v2/admin/ops/account/abuse-quota`:

```json
{ "tenantId": "tnt_example", "vmMinutesPerDay": 120, "runsPerDay": 500, "r2Bytes": 2147483648 }
```

The corresponding MCP tools are `unsuspend_account` and `raise_abuse_quota`, with the same payloads.
These are explicitly mutating tools. A request to read a report does not authorize changing account access.

## Inventory existing storage

Before enabling storage quotas for legacy tenants, inventory their existing media, skills and camelFS objects:

`POST /v2/admin/ops/account/storage-inventory`:

```json
{ "tenantId": "tnt_example" }
```

The response is `{ "done": false, "phase": "media", "objects": 1000, "bytes": 8192, "status": { ... } }`.
Counts describe the current page; `status.usage.r2Bytes` includes the accumulated stored-byte inventory.
Repeat the request until `done` is `true` for every legacy tenant before enabling their storage quotas.
Each request performs bounded work and saves its cursor. Interrupted calls can be retried safely.
The action preserves data and records the operator in Worker logs.

The matching MCP tool is `inventory_account_storage`, with the same `tenantId` payload. It is explicitly mutating
because it advances the inventory cursor and updates usage. There is no dashboard control for this setup action.

## Manage invites

The dashboard's **Signup invites** dialog lists invite IDs, notes, expiry, remaining uses and revocation state.
The code is shown only in the mint response and cannot be recovered from the list. The service stores a hash,
not the plaintext code. Send the code to the intended recipient through an approved channel.

| Backend route | Action |
|---|---|
| `GET /v2/admin/ops/invites` | List metadata without secret codes |
| `POST /v2/admin/ops/invites` | Mint an invite |
| `POST /v2/admin/ops/invites/revoke` | Revoke by invite ID |

Example mint payload:

```json
{ "expiresInHours": 24, "uses": 1, "note": "Pilot account" }
```

Omitting lifetime and use count uses the service defaults: 168 hours and one account. The dashboard initially
shows 24 hours and one account. Minting returns `{ "invite": { "id": "...", "code": "...", ... } }`.
Revoke with `{ "id": "<id from the list or mint response>" }`; existing accounts remain intact.

The MCP report tool is `invites`. The mutating tools are `mint_signup_invite` and `revoke_signup_invite`.
Mint is not idempotent: if its response is lost, inspect the invite list before creating another code.
All responses use `Cache-Control: no-store`.
