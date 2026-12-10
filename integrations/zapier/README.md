# camelRun app for the Zapier Developer Platform

A Zapier Platform CLI app (TypeScript, `zapier-platform-core` 19.3.0) over camelRun's native `/v2` REST API, so
camelRun can be listed in Zapier's app directory. It is an isolated package: nothing in the repo's root build, the
Worker deploys or the v2 test suite loads it. CI runs it as its own `zapier` job (install, typecheck, build, unit
tests, schema validation, all offline), and a change only under `integrations/zapier/` runs that job alone and
deploys nothing.

## Listing defaults

| Setting | Value |
| --- | --- |
| Name | camelRun |
| Description | camelRun is a managed agent runtime for developers: create agents with their own computer, send them messages and read the results. |
| Category (suggested) | Developer Tools / AI |
| Homepage | https://camelai.com/run |
| Logo | `logo.png`: the camelRun logo from `plugins/chatgpt/plugin/assets/logo.png`, 512x512 RGBA PNG |
| API | `https://run.camelai.com/v2` (native API; not the `/anthropic/v1` facade) |
| Auth | Custom (API key): one password field, sent as `Authorization: Bearer <key>` |
| Auth test | `GET /v2/me` |
| Connection label | The account's team name, else its name, else its tenant id (never the key) |

The listing copy describes camelRun as developer infrastructure (a managed agent runtime). Keep labels, help text
and the description to agent-runtime terms.

`CAMELRUN_BASE_URL` overrides the API base URL. It exists for tests and the local smoke script only; never set it
in the live app's environment.

## Operations

| Kind | Key | Label | API |
| --- | --- | --- | --- |
| Create | `upsert_agent` | Create or Update Agent | `PUT /v2/agents/:key` with `instructions`, `model`, `definition`, `builtins`, `spendLimitUsd` (each optional; a field left out is unchanged) |
| Create | `send_message` | Send Message to Agent | `POST /v2/agents/:idOrKey/runs` with `prompt`, `wait: false`, `admission: "queue"`, optional `idempotencyKey` and `spendLimitUsd` (with `whileRunning: "queue"`) |
| Search | `find_agent` | Find Agent | `GET /v2/agents/:idOrKey` (key or id; a 404 is "not found") |
| Search | `find_run` | Find Run | `GET /v2/agents/:idOrKey/runs/:runId`: status, reply text, structured output, usage, error |
| Search | `get_history` | Get Agent History | `GET /v2/agents/:idOrKey/history?before=latest&limit=N`: transcript, last reply, messages as line items |
| Trigger | `run_completed` | Run Completed | REST hook: `POST /v2/webhooks { url, events: ["run.completed"] }`, `DELETE /v2/webhooks/:id` |
| Trigger (hidden) | `agent_list` | List Agents | `GET /v2/agents?limit=200&order=recent`: the agent dropdowns (`agent_list.id.key`) |
| Trigger (hidden) | `model_list` | List Models | `GET /v2/models` (available models only): the model dropdown |

There is no delete or other destructive action.

### Send Message to Agent is asynchronous

Zapier ends an action after 30 seconds, and an agent's turn can take longer, so the action starts the run with
`wait: false` and returns its run id at once (about 0.2 s in the live smoke test). To use the reply:

- start another Zap with the **Run Completed** trigger (its `text` field is the reply), or
- add **Find Run** after the action, with a Delay step if the agent needs time.

A run over the account's concurrency limit is queued (`status: "queued"`, `queue_position`) instead of failing.

**Idempotency.** camelRun keeps a run's idempotency key for good, so a key derived from the message alone would stop
the same message from ever being sent again. The action therefore sends one only when the user maps an
**Idempotency Key** (for example the ID of the record that started the Zap). It sends
`zp-<sha256(zap id + key)[:32]>`: a retried step gets the run it already started, and two Zaps that use the same
value don't collide. Without a key, a retried step can send the message twice.

### Run Completed

- A camelRun webhook is account-wide. Each Zap that turns the trigger on creates one webhook endpoint and deletes it
  when the Zap is turned off. With an agent chosen, `perform` keeps that agent's runs (matched by id or key) and drops
  the rest.
- The delivered envelope is `{ id, type, tenantId, createdAt, data: { agentId, agentKey, runId, text, output, usage } }`
  (`v2/worker/src/webhooks.ts`, `agent/events.ts`). The item's `id` is the event id; `created_at` is ISO-8601. The
  reply text is already in the payload (`text`), so no Find Run step is needed for it. A run started with an `actor`
  sends `{ agentId, agentKey, runId, actor, context, text }` without `usage`; cost and tokens are then empty: use
  Find Run.
- Only successful runs trigger it. Failed and cancelled runs send `run.failed` and `run.cancelled`, which this
  trigger does not subscribe to.
- `performList` (test data in the editor): with an agent chosen, that agent's latest completed runs
  (`GET /v2/agents/:idOrKey/runs`); otherwise the latest completed run of each of the 20 most recently active agents
  (`GET /v2/agents?order=recent`, then `GET .../runs/:runId`, at most 3). No core API change was needed. The items
  have the same fields as a live delivery; their `id` is the run id.

## Limitations

- **Webhook signatures are not checked.** camelRun signs each delivery (`X-CamelRun-Signature`, HMAC-SHA256 with the
  webhook's secret). A Zapier REST hook cannot verify a signature, so the app drops the secret `POST /v2/webhooks`
  returns and never stores it. Anyone who learns a Zap's hook URL could post a fake `run.completed` to it. Zapier's
  hook URLs are unguessable; a Zap that acts on the reply in a way that matters can confirm it with Find Run.
- **Webhook endpoints per account.** An account has at most 12 webhooks, enabled or paused. Each live Run Completed
  Zap is one endpoint, and every endpoint gets every `run.completed` of the account, so many Zaps mean many deliveries
  per run. Turning on a Zap past the limit is refused with the API's own message (`409 webhook_limit_reached`): delete
  an unused webhook or turn off another Zap.
- **Retried subscribes.** `POST /v2/webhooks` is idempotent on URL and event set. If Zapier retries a subscribe whose
  first answer was lost, the API returns the same webhook (`200`, without the secret the app drops anyway), so a Zap
  never ends up with two endpoints or each run twice.
- **Key scope.** Use a full-access API key. `POST /v2/webhooks` needs the `*` scope, and `GET /v2/me` needs
  `tenant:read`; a narrower key connects only if it has `tenant:read`, and then Run Completed fails to turn on.
- The agent dropdown lists the 200 most recently active agents; any other agent can be entered by key or id.
- English only.

## Develop

```sh
cd integrations/zapier
npm ci
npm run typecheck
npm test          # vitest + nock; never calls the network
npm run build     # src/ -> dist/; index.js loads dist/
```

Tests: `test/*.test.ts`, one file per area, using `createAppTester` from `zapier-platform-core` and `nock`. The
`run.completed` envelope and run record in `test/helpers.ts` follow the shapes the Worker sends.
`test/definition.test.ts` validates the whole definition with `zapier-platform-schema` (offline, the same schema
`zapier-platform validate` uses) and checks the conventions: Title Case labels, trigger descriptions that start "Triggers
when", help text on every input, samples and output fields on every operation, ISO-8601 sample dates, dropdowns on
agent fields, no destructive operation, and none of the automation-product wording in the listing text.
`zapier-platform validate` itself is not run: it needs the Zapier CLI and its style check calls Zapier's servers.

### Live smoke test (not in CI)

```sh
npm run build
CAMELRUN_API_KEY_FILE=/path/to/key node scripts/live-smoke.mjs
```

The file holds a key, or JSON with an `apiKey` field. Against production it runs the auth test, creates the agent
`zapier-smoke-<timestamp>` (`azure/gpt-6-luna`, `SMOKE_MODEL` to change it, $0.05 spend limit), finds it, subscribes
and at once unsubscribes a webhook at `https://example.com/zapier-smoke`, sends "Say ok" twice with one idempotency key
(same run), polls Find Run until it completes (90 s at most), reads the history and the trigger's sample list, and
deletes the agent. It prints statuses and cost, never the key. A run costs about $0.0002.

## Publishing (needs a person; nothing here talks to Zapier)

Steps with the Zapier CLI (`zapier-platform-cli` 19 installs the `zapier-platform` command), by the account owner:
`npm i -g zapier-platform-cli`, `zapier-platform login`, `zapier-platform register "camelRun"` (creates
`.zapierapprc`, which stays out of git), `zapier-platform push`, then the listing form and "Submit for
review" in the developer dashboard.

Zapier's publishing requirements and where each stands:

- [ ] Developer account on an @camelai.com address. An admin's email domain must match the homepage domain (7.2, M005).
- [ ] Agree to the Developer Terms of Service (U001).
- [ ] Branding: name "camelRun"; description starting "camelRun is a..." with no links and no mention of Zapier (done,
      above); homepage URL; logo of at least 512x512, square, RGBA PNG (`logo.png`, from the camelRun ChatGPT plugin:
      a white camel on a black rounded square; check the corners are transparent before upload).
- [ ] Category: Developer Tools / AI (suggested).
- [ ] Public, documented API with production endpoints over HTTPS (5.1, 5.2, 5.4, 4.2): `docs/reference/` and
      `v2/docs/API_V2.md`. Some public webhook guides still say "Retired v1 API": check that the docs a reviewer reads
      describe `/v2/webhooks` and runs.
- [ ] Privacy policy and terms URLs. The current privacy policy (https://camelai.com/privacy-policy) does not name
      camelRun or give a retention period; reviewers may ask.
- [ ] Test account for Zapier's reviewers: a non-expiring camelRun account for integration-testing@zapier.com whose
      password Zapier support can change, with credit to run agents (7.1).
- [ ] Every trigger, action and search used in a live Zap with a successful run, and those Zaps kept on (5.3, T001, S002).
- [ ] 3 users other than camelAI with a live Zap using the app (S001).
- [ ] Submit for review. Once approved the listing is in Beta for 90 days.
