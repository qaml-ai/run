### Console OAuth sign-in is checked with the provider, not taken from the ingress

`POST /v2/admin/console/oauth-login` returns the signed-in account's console API key. It now takes the identity from
the provider's own proof, which the ingress sends with every Google and GitHub sign-in: Google's ID token (signature,
issuer, `GOOGLE_CLIENT_ID` as audience, issued within 10 minutes, verified email) or the GitHub access token (the
Worker asks GitHub for the user and its verified emails). A proof that does not verify is refused with
`403 provider_proof_invalid`, and a body naming another account than the proof does is refused too.
With `CONSOLE_OAUTH_PROOF=required` on the API Worker, a sign-in without proof is refused with
`401 provider_proof_required`, so the admin key alone can no longer fetch an account's console key. Rollout: set
`GOOGLE_CLIENT_ID` on the API Worker, deploy, then set `CONSOLE_OAUTH_PROOF=required`. See
`docs/operations/deploy-your-own-cloudflare.md` (Console and ops).

Production now runs with `CONSOLE_OAUTH_PROOF=required`, and `GOOGLE_CLIENT_ID` is a required secret on
`camelrun-v2-prod` (the ingress's value).
