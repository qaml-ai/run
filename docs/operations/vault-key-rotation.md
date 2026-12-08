# Rotating the vault sealing key

`VAULT_SECRET` seals every secret camelRun stores for a customer: provider keys and headers, channel bot tokens and
signing secrets, vault credentials and their OAuth tokens, GitHub repository tokens, MCP and webhook tool headers,
webhook signing secrets, browser-session cookies and credentials, console API keys, deployment, automation and agent
tokens, AgentCore access keys and team-invite tokens. It also signs consent CSRF tokens (15 minutes) and media URLs
(1 hour), and tags AgentCore access-key ids. This page replaces it with a new value without making any of that
unreadable.

Plan on about four days, most of it waiting. Durable Objects take a new version (a deploy or a `wrangler secret put`)
with a delay of up to 24 hours (`code_update_strategy: deferred`, `max_delay: 86400`). Until then, an object runs the
previous version, with the previous secrets and vars.

> **Once step 3 starts, never deploy a release without the key ring.** Values sealed with the next key carry its key
> id (`v2.<id>.`, `b2.<id>.`, `crsh1.<id>.`), and they keep it after promotion: tagged values stay tagged, and a
> release from before the key ring rejects them. This holds during the rotation and after it. It rules out
> `wrangler rollback` or a deploy to a version from before the key ring, and a revert of the key-ring change. Fix a
> bad release forward, or roll back only to a release that has the key ring. The rollbacks on this page keep the code.

## How it works

- `VAULT_SECRET` is the current key. `VAULT_SECRET_NEXT` (optional secret) is the next key. `VAULT_SEAL_KEY`
  (optional plain var) chooses the key that seals new values: `current` (the default) or `next`.
- Every key has a key id: the first 8 bytes of a SHA-256 over a fixed label and the key, in hex (16 characters). It
  is safe to show, and it names a key whichever variable holds it.
- Sealed with the current key, values look exactly as before (`v1.`, `b1.`, `crsh1.vs1.`), with no key id. Sealed
  with the next key, they carry its id (`v2.<id>.`, `b2.<id>.`, `crsh1.<id>.`).
- A value with a key id opens with the configured key that has that id; if neither variable holds it, the error is
  `vault_key_missing`. A value without one is tried with `VAULT_SECRET`, then `VAULT_SECRET_NEXT`.
- Signatures are made with the sealing key and accepted under either key.
- The re-seal sweep (`POST /v2/admin/vault-reseal`, driven by `v2/scripts/vault-reseal.mjs`) visits every Durable
  Object that holds sealed values and seals each value again under the sealing key. It reports counts by key id, and
  failures by location. It never returns or logs a value.
- `node scripts/vault-reseal.mjs status` shows each Worker's key ids: `current`, `next` (`null` when
  `VAULT_SECRET_NEXT` is unset) and `sealing`, and a `warning` when `VAULT_SEAL_KEY` can't be used. The API Worker
  answers for itself. The tenant and camelfs Workers answer from one of their Durable Objects, which can show a
  change up to 24 hours late. When `status` shows a change, the objects it read have it, not every object: the
  24-hour waits below cover the rest.

The rule behind the order: no value is sealed with a key before every Worker and every Durable Object holds that key,
and no key is removed while anything still needs it.

## Before you start

- Three Workers hold the key: `camelrun-v2-prod` (API), `camelrun-v2-prod-tenant` (TenantDO) and
  `camelrun-v2-prod-camelfs` (its egress gateway opens vault credentials). Every step that sets a secret or var sets
  it on all three, with the same value, unless it says otherwise.
- Generate the new key and the AgentCore id secret on your machine, into files only you can read. Never paste them
  into a chat, a ticket or your shell history:

  ```sh
  umask 077; mkdir -p ~/vault-rotation
  openssl rand -base64 32 | tr -d '\n' > ~/vault-rotation/vault-next
  openssl rand -base64 32 | tr -d '\n' > ~/vault-rotation/agentcore-key-id
  ```

- Compute the new key's id from the file. It prints the 16-character id `status` will show for that key, never the
  key itself. This page calls it `NEW_ID`, and the `current` id `status` shows at step 1 `OLD_ID`. From `v2/`:

  ```sh
  node scripts/vault-reseal.mjs fingerprint ~/vault-rotation/vault-next
  ```

- Add both to the production secrets record (AWS Secrets Manager `camelrun/v2/production/worker`, us-west-2) as
  `VAULT_SECRET_NEXT` and `AGENTCORE_KEY_ID_SECRET`, so the record matches what the Workers hold at every step.
- Reaching the admin endpoint: an edge firewall rule blocks public `/v2/admin*` requests on `run.camelai.com` and
  `agents.camelai.dev`. Use a path the rule allows, for example a temporary allow rule for your IP address, and have
  it removed when the rotation is done. Give the script that address with `--url <base>` or `CAMELRUN_URL`. It has no
  default.
- For the sweep, from `v2/`: on the hosted deployment an ops Access service token in `CF_ACCESS_CLIENT_ID` and
  `CF_ACCESS_CLIENT_SECRET` (the script calls `/ops/v2/admin/vault-reseal` through the ingress; the API Worker has no
  public route), or for a Worker reached directly `CAMELRUN_ADMIN_KEY_FILE` (a file holding its `ADMIN_SECRET`), and
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` with read access to Durable Object namespaces (the script lists
  object ids, as `scripts/camelfs-gc.mjs` does). It keeps its progress in a state file (`vault-reseal-<command>.json`,
  or `--state <file>`) and the step 1 baseline in `vault-reseal-baseline.json` (or `--baseline <file>`). Keep both
  until the rotation is done.

## Steps

### 1. Deploy the code

Ship the release that has the key ring through the normal pipeline. Nothing changes: with only `VAULT_SECRET` set,
values are sealed byte for byte as before.

You see: `status` prints the key ids as the API, tenant and camelfs Workers see them. Each shows `current` (the id of
`VAULT_SECRET`, `OLD_ID`), `next: null`, and `sealing` equal to `current`.

Take a baseline: `node scripts/vault-reseal.mjs dry-run`. Every value is under `OLD_ID`.

- The first dry-run that completes without a failed object records, for each namespace, how many objects it listed
  and how many values it opened, in the baseline file. Later dry-runs leave a recorded namespace as it is.
- `run` and `verify` refuse to start without a baseline. They fail when a namespace lists no objects, or fewer
  objects or values than its baseline: a sweep that reached nothing must not pass.
- A namespace that is legitimately empty (AgentCoreDO with no AgentCore customers, for example) needs
  `--allow-empty <namespace>` on every command, the dry-run included.
- If `run` or `verify` later fails the baseline, find out why. When deleted accounts or agents explain the drop, move
  the baseline file aside and take a new one with `dry-run`.

Note the `unopenable` count: those values were unreadable before you started (sealed under a key this deployment
never had). You pass that number to `verify` later as `N`, so old damage isn't mistaken for new.

Roll back: redeploy the previous release. This is safe only until step 3 starts (see the warning at the top).

### 2. Add the next key and the AgentCore id secret

```sh
cd v2
for c in worker/wrangler.production.jsonc worker/wrangler.production-tenant.jsonc worker/wrangler.production-camelfs.jsonc; do
  npx wrangler secret put VAULT_SECRET_NEXT -c "$c" < ~/vault-rotation/vault-next
done
npx wrangler secret put AGENTCORE_KEY_ID_SECRET -c worker/wrangler.production.jsonc < ~/vault-rotation/agentcore-key-id
```

`AGENTCORE_KEY_ID_SECRET` goes only on the API Worker: it is the only script that mints or checks AgentCore
access-key ids. You can do this step right after step 1. Still nothing is sealed with the new key.

You see: `status` shows `next` with the new key id on all three Workers; `sealing` is still `current`. New
AgentCore access-key ids are tagged with `AGENTCORE_KEY_ID_SECRET` from now on.

Then revoke every existing AgentCore access key and ask those customers to mint a new one
(`POST /v2/agentcore/access-keys`), once. Ids minted before this step are tagged under the old vault key and stop
working at step 5. Ids minted from now on survive this rotation and later ones. If you revoke earlier, before this
release ships, the customers who re-mint then will have to re-mint again at step 5.

**Wait 24 hours** after the later of steps 1 and 2, so every Durable Object runs the new code and holds
`VAULT_SECRET_NEXT`. If you start step 3 earlier, a value sealed with the new key can reach an object that can't open
it yet.

**Gate before step 3:** `status` shows `next` equal to `NEW_ID` on all three Workers. Any other id means that Worker
holds a different value: put the secret again from the file, and wait another 24 hours.

Roll back: `npx wrangler secret delete VAULT_SECRET_NEXT -c <config>` on all three. Safe until step 3.

### 3. Seal with the next key

In the Cloudflare dashboard, on each of the three Workers, add the plain-text variable `VAULT_SEAL_KEY` with the value
`next` (Settings, Variables and Secrets). `keep_vars` keeps it across deploys.

You see: `status` shows `sealing` equal to `NEW_ID` on all three (up to 24 hours later for tenant and camelfs).
Values written from now on carry the new key id, and `dry-run` shows the count under the new id growing as customers
write. A wrong value in the var (anything but `current` or `next`), or `next` without `VAULT_SECRET_NEXT`, seals with
the current key: `status` then shows a `warning` and `sealing` equal to `current`. A misspelt variable name shows no
warning, only `sealing` equal to `current`. `run` and `verify` refuse in both cases: every Worker must report no
warning and seal with the id you pass as `--expect-sealing`.

**Wait 24 hours** after you set the var on the last Worker, then start step 4. Until then some Durable Objects still
seal new values with the old key, and `status` can't show which. `dry-run` is fine meanwhile.

Roll back:

1. Set `VAULT_SEAL_KEY` to `current` (or delete it) on all three.
2. **Wait 24 hours**, so no Durable Object still seals with the next key.
3. Sweep everything back under the current key: repeat
   `node scripts/vault-reseal.mjs run --rollback --expect-sealing OLD_ID` until a pass changes 0 values, then run
   `verify --rollback --expect-sealing OLD_ID --accept-unopenable N`. `run` and `verify` require `--rollback` exactly
   when the Workers seal with the current key while `VAULT_SECRET_NEXT` is set, and refuse it otherwise.

Keep `VAULT_SECRET_NEXT` until that verify passes, because values sealed with it in the meantime need it. Keep the
code too (see the warning at the top).

### 4. Re-seal everything under the new key

```sh
cd v2
node scripts/vault-reseal.mjs run --expect-sealing NEW_ID      # repeat until a pass changes 0 values
node scripts/vault-reseal.mjs verify --expect-sealing NEW_ID --accept-unopenable N
```

`run` refuses to start unless the API, tenant and camelfs Workers report the same key ids, none reports a warning,
and all seal with `NEW_ID`. It lists every object of each namespace that holds sealed values (TenantDO first, then
AgentDO, ChannelDO and AgentCoreDO), visits each in bounded steps, and repeats with fresh listings until no object is
new. Each step names `NEW_ID`: an object that seals with another key refuses before it writes anything
(`vault_sealing_key_mismatch`) and is listed as a failed object. It is still on an older version; wait, and run
again. Interrupt `run` whenever you like and start it again: it resumes from its state file, and a value already
under the sealing key is never written again. One object that fails does not stop the run; it is listed at the end
and the script exits non-zero.

**Repeat `run` until a pass changes 0 values, then run `verify`.** A pass without failures ends by saying how many
values it changed. A request that read a sealed value before the sweep re-sealed it can write the old value back
when it finishes: for example a channel update, a channel being paired or disabled, or an update of a static vault
credential, while the sweep passes over that object. Such a window lasts one request, so a pass that finds nothing
to change shows none is left. (`mcp_oauth` vault credential updates also compare the sealed fields, so they retry
with the re-sealed values instead.)

You see: totals by key id, the number re-sealed, values `waiting` (see below), `unopenable` values, other failures
by location (table and column or document path, never a value), and objects that failed. `dry-run` shows the same
counts without writing.

`verify` refuses to start on the same conditions as `run`. It passes (exit 0) only when every value opens with the
sealing key and is under it, nothing is waiting, there are no more unopenable values than the number you accept,
every namespace listed objects and none fell below its baseline, and its scan of Durable Object storage finds no
ciphertext in an old format (`v1.`, `b1.`, `crsh1.vs1.`) or under another key id, outside the conversation tables it
skips.

`waiting` counts parked MCP inputs (a run waiting for a customer's answer to an MCP elicitation) whose saved state is
still sealed under the old key. The sweep can't re-seal those: pi-durable keeps the parked task in memory and would
write the old value back. Each resolves when the customer answers, or expires: by default 14 days after it was
asked. `verify` prints the latest expiry. Either wait for it, or pass `--accept-waiting`: when such a run resumes
after step 5, that one tool call fails with "Stored secret does not open with any configured vault key" and the run
carries on. Note the `waiting` count of your last `verify` as `W` for step 6.

Before step 5, also check that the copies the sweep can't reach are gone (see "What the sweep does not reach"):

- At least 1 hour has passed since the end of the 24-hour wait after step 3 (signed media URLs live 1 hour, consent
  CSRF tokens 15 minutes).
- `EVENTS_QUEUE` and `camelrun-v2-prod-events-dlq` hold no message older than the end of the final `run` (the pass
  that changed 0 values). A channel reply copies the channel's sealed signing secret when it is queued, so an older
  message can still carry the old key. With 5 retries backing off from 30 seconds, a backlog normally clears within
  the hour.

Failures: `unopenable` means no configured key opens the value. A value that was readable at the baseline and is
unopenable now is a bug: stop and investigate before step 5. `key_missing` means a value carries a key id neither
variable holds. `malformed` means a stored row isn't valid JSON or a valid id; it was never readable.
`vault_sealing_key_mismatch` means an object that hasn't taken the new configuration yet; nothing was written there.

### 5. Promote

On all three Workers, in this order:

1. `npx wrangler secret put VAULT_SECRET -c <config> < ~/vault-rotation/vault-next`
2. Delete the `VAULT_SEAL_KEY` variable in the dashboard.
3. `npx wrangler secret delete VAULT_SECRET_NEXT -c <config>`

Do 1 on all three before 2 on any. Deleting the var while `VAULT_SECRET` still holds the old key would seal new
values with the old key again.

**Gate between 1 and 3:** after 1, `status` must show `current` equal to `NEW_ID` on all three Workers before you do
2, and still before you do 3. Tenant and camelfs can take up to 24 hours to show it. Any other id means that Worker
holds a different value: put the secret again and go no further. Going on there would seal new values with the wrong
key (2) or leave that Worker without the new one (3).

Update the production secrets record to match: `VAULT_SECRET` is the new value and `VAULT_SECRET_NEXT` is gone. Keep
the old value somewhere safe until step 6 is done; it is your rollback.

You see: once the objects it reads have the change, `status` shows `current` equal to `NEW_ID`, `next: null`, and
`sealing` equal to `current`. New values are sealed in the formats without a key id again, now under the new key.
Values carrying the new key id keep opening: the id now matches `VAULT_SECRET`. Durable Objects still on the previous
version during the next 24 hours hold both keys and keep working.

Roll back: put the old value back as `VAULT_SECRET_NEXT` on all three, and leave `VAULT_SEAL_KEY` unset. Everything
sealed under either key opens again, and new values keep sealing with the new key. Keep the code (see the warning at
the top).

### 6. Verify

- **Wait 24 hours** after the last change of step 5, so every Durable Object runs the final configuration, including
  the objects `status` reads. Until then `verify` can refuse: a status read can still show both slots holding the new
  key.
- `node scripts/vault-reseal.mjs status`, then
  `verify --expect-sealing NEW_ID --accept-unopenable N+W`. After promotion, `verify` requires every value to open
  with the current key; the old formats are normal again. Parked MCP inputs still sealed under the old key can't open
  any more, so they count as unopenable now: `W` is the `waiting` count from step 4.
- Spot-check through the product: a run on a customer's own provider key, a webhook delivery and its signature, an
  MCP server or webhook tool with headers, a vault credential, a console sign-in, a channel message, and an AgentCore
  SigV4 call with a re-minted access key.
- For the next 24 hours, search the Worker logs for `vault_key_missing`, `tool_header_unsealable`,
  `tool_header_key_unknown` and "does not open with any configured vault key". A hit means a value the rotation
  missed: put the old value back as `VAULT_SECRET_NEXT` (step 5's rollback), run the sweep with
  `run --rollback --expect-sealing NEW_ID` (the Workers then seal with the current key while `VAULT_SECRET_NEXT` is
  set), and find out why.
- When everything is clean, destroy the old value and `~/vault-rotation`, and have the temporary firewall allow rule
  removed.

## What the sweep does not reach

| Where | How long it lives | After the old key is gone |
| --- | --- | --- |
| Channel replies queued on `EVENTS_QUEUE` and its dead-letter queue carry a copy of the channel's sealed signing secret | Until delivered: 5 retries backing off from 30 seconds, then 3 on the dead-letter queue | That delivery can't be signed. Other webhook deliveries read their secret at delivery time and are unaffected |
| A request in flight while the sweep re-seals its object can write back the value it read | One request | That value can't be opened. Repeating `run` until a pass changes 0 values (step 4) finds it first |
| Parked MCP inputs (pi task checkpoints in AgentDO) | Until answered or expired, 14 days by default | That tool call fails with a clear error; the run continues |
| Signed media URLs and consent CSRF tokens | 1 hour and 15 minutes | They stop verifying early |
| AgentCore access-key ids minted before step 2 | Until revoked | `UnrecognizedClientException`; the customer mints a new key |
| A Durable Object restored to a point before step 4 | The restore's lifetime | Its values need the old key: put it back as `VAULT_SECRET_NEXT` and run the sweep |

Workflow instances (OpenAI automations, Anthropic deployments) hold no sealed values: they read them from TenantDO
when they run, so the sweep covers them. Console session cookies use `CONSOLE_SESSION_SECRET`, not this key.

## Where the sealed values are

The sweep's list is `v2/worker/src/lib/vault-reseal-sites.ts`; each is re-sealed in place with a compare-and-set, so
a concurrent write wins and the next pass picks it up.

- TenantDO (tenant Worker): `agents_index.sealed_token`; `provider_keys` and `scoped_provider_keys` (`sealed_api_key`,
  `sealed_headers_json`); `webhooks.sealed_secret`; `cma_webhook_endpoints.sealed_secret`; `channels` (`sealed_secret`,
  `sealed_credentials`, `sealed_webhook_secret`, headers in `agent_config_json`); headers in `definitions.config_json`;
  `team_members.key_sealed`; `team_invites.token_sealed`; `console_accounts.sealed_console_key` and the
  `console_session_key` KV entry; `elevenlabs_call_webhooks.sealed_secret`; `elevenlabs_call_agents.sealed_tool_secret`;
  channel replies in `tenant_webhook_deliveries.message_json`; and, in `compat_docs.doc_json`, OpenAI agent and
  session secrets, automation and deployment keys and requests, GitHub tokens, and vault credentials with their OAuth
  refresh tokens and client secrets.
- AgentDO (API Worker): headers in `config.config_json`; `browser_sessions.sealed_state`, `browser_profiles.sealed`,
  `browser_run_credentials.sealed`; channel replies in `app_webhook_deliveries` and `pending_channel_replies`; parked
  MCP state in `pi_tasks` (counted, not re-sealed).
- ChannelDO (API Worker): the `config` row (signing secret, credentials, headers in the agent config).
- AgentCoreDO (API Worker): `ac_access_keys.sealed`.
