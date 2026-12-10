### Freebuff ad conversion tracking (camelAI's own deployment)

With `FREEBUFF_TAG_ID` set on the ingress, the console page on run.camelai.com carries Freebuff's tag, and a new
account keeps the Freebuff ad click id (`bfcid`) it signed up with. With the `FREEBUFF_INGEST_KEY` secret on the Worker
that runs TenantDO, each such sign-up is reported once to Freebuff as `signup_completed` from the backend, retried for up
to 24 hours. Visitors in the EU/EEA, the UK, Switzerland or an unknown country get no tag, and no click id is kept for
them. Self-hosted deployments set neither and are unchanged. See `docs/operations/deploy-your-own-cloudflare.md`
(Freebuff ad conversions).

Config changes: `FREEBUFF_TAG_ID` (ingress var, set in `v2/ingress/wrangler.jsonc`), `FREEBUFF_INGEST_KEY` (secret,
optional; `camelrun-v2-prod-tenant` in production).
