### Console OAuth sign-in is checked with the provider, not taken from the ingress

`POST /v2/admin/console/oauth-login` returns the signed-in account's console API key. It now takes the identity from
the provider's own proof, which the ingress sends with every Google and GitHub sign-in: Google's ID token (signature,
issuer, `GOOGLE_CLIENT_ID` as audience, issued within 10 minutes, verified email) or the GitHub access token (the
Worker asks GitHub for the user and its verified emails). A proof that does not verify is refused with
`403 provider_proof_invalid`, and a body naming another account than the proof does is refused too.
With `CONSOLE_OAUTH_PROOF=required` on the API Worker, a sign-in without proof is refused with
`401 provider_proof_required`, and a GitHub proof must be a token issued to camelRun's own OAuth app (checked with
`GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` on the API Worker). This closes the `oauth-login` route only. The admin
key still yields credentials through other admin routes, which are closed from the public internet only by the ingress
change that strips `X-Admin-Key` everywhere and by rotating `ADMIN_SECRET`: `POST /v2/admin/console/session`
(`landing`/`switch` take an account id and a timestamp), `POST /v2/tokens` with `X-Tenant-Id`,
`/v2/admin/console/v1-link` and `/link` (which trust the body's verified emails), and `/v2/admin/console/account-email/*`.
Rollout: set `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` on the API Worker, deploy, then set
`CONSOLE_OAUTH_PROOF=required`. See `docs/operations/deploy-your-own-cloudflare.md` (Console and ops).

Production now runs with `CONSOLE_OAUTH_PROOF=required`, and `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID` and
`GITHUB_CLIENT_SECRET` are required secrets on `camelrun-v2-prod` (the ingress's OAuth apps).
