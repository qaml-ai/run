### Zapier app for camelRun (not yet published)

`integrations/zapier` is a Zapier Platform CLI app over the native `/v2` API, ready for submission once the
listing prerequisites are in place (see `integrations/zapier/README.md`). Nothing is published or deployed by this
change.

- API-key connection (`Authorization: Bearer cr_live_...`), tested with `GET /v2/me`, labelled with the account name.
- Actions: Create or Update Agent (`PUT /v2/agents/:key`), Send Message to Agent (`POST /v2/agents/:idOrKey/runs`
  with `wait: false`, returns the run id at once; an optional idempotency key makes retries safe).
- Searches: Find Agent, Find Run (status, reply, usage, error), Get Agent History.
- Trigger: Run Completed, a REST hook on `POST /v2/webhooks` with `events: ["run.completed"]`; each subscription is
  one webhook endpoint in the account, removed when it is turned off.
- CI: a `zapier` job (install, typecheck, build, unit tests, schema validation, all offline). A change only under
  `integrations/zapier/` runs that job alone. No core API, config or deploy change.
