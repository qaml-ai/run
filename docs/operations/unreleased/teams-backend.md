The Teams backend ships disabled. When enabled, people can join a tenant by invitation, switch teams and use a
per-person console key. Admins manage members, roles and invitations. Removing someone ends their console and
hosted MCP access to the team. Removing or demoting a founder also invalidates older OAuth grants and outstanding
codes without an account ID. Team API keys survive removal unless the admin requests key revocation.

Accepting an invite requires a verified address on the account, including a verified secondary address at GitHub.
Google sign-in suggests the invited address. The invite page can check `emailSignup` to see whether this deployment
can send verification email. Password invite signup requires email delivery and waits for verification before the
person joins. Enable Teams after account-email verification is available. A provider-verified inviter can appear
by name in the email sender.

Teams share a limit of 1,000 queued invite emails per rolling day. When the limit is reached, admins can still
create or resend an invite and copy its working link. Resend rotates the link. The directory logs
`team_invite_email_global_cap` and marks email delivery failed.

1. Deploy the API Worker, tenant script and ingress with Teams off. Sign-in keeps issuing the existing cookies, team routes return
   404, and `/v2/me` keeps its existing shape. Deferred Durable Objects pick up the new methods within 24 hours.
2. At least 24 hours later, with the updated ingress in place, set `TEAMS_ENABLED=true` on the API Worker and
   tenant script. Ingress upgrades old console cookies on use. If a required object method is missing,
   Teams requests return 503. Turning the flag off still enforces OAuth cutoffs already recorded on updated tenants.
3. After 30 days from the last issuance of an old-format cookie, deploy the planned cleanup. Ingress will require
   an account ID except for scan login. Retire cookie upgrades and shared console-key issuance, and delete shared
   `console-session` keys on tenant schema initialization.

Config changes: The tenant script gets the same `EMAIL` binding, sender allowlist and `EMAIL_FROM` as the API Worker
to deliver invitations. Set `TEAMS_ENABLED=true` on both scripts to enable Teams. The default is off.
Deployments without email delivery can share invite links.
