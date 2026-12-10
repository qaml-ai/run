### Freebuff ad conversion tracking (camelAI's own deployment)

With `FREEBUFF_TAG_ID` set on the ingress, signed-out sign-in and sign-up entry pages (`/console/`, `/console/sign-in`,
`/console/signup`) on `run.camelai.com` only (never `agents.camelai.dev` or the signed-in console) carry Freebuff's
tag, and a new account keeps the Freebuff ad click id (`bfcid`) it signed up with. With the `FREEBUFF_INGEST_KEY` secret
on the Worker that runs TenantDO, each such sign-up is reported once to Freebuff as `signup_completed` from the backend
(password sign-ups once the email is verified), retried for up to 24 hours. Visitors in the 43 restricted EU/EEA, UK
and Swiss countries/territories (including EU outermost regions, Åland, Gibraltar and UK Crown Dependencies), unknown
countries, or with Global Privacy Control (`Sec-GPC: 1`) get no tag and keep no click id. Self-hosted deployments set
neither and are unchanged. See `docs/operations/deploy-your-own-cloudflare.md` (Freebuff ad conversions).

Config changes: `FREEBUFF_TAG_ID` (ingress var, set in `v2/ingress/wrangler.jsonc`), `FREEBUFF_INGEST_KEY` (secret,
optional; `camelrun-v2-prod-tenant` in production).
