### Teams on in production

Teams is now on at run.camelai.com: admins can invite coworkers by email from Settings → Team, and people can belong
to several teams and switch between them. Adding people is free. Invites can only be accepted by an account whose
verified emails include the invited address. Details: the Teams backend and account email notes in this release.

Config changes: `TEAMS_ENABLED=true` on the production API Worker (`camelrun-v2-prod`) and tenant script
(`camelrun-v2-prod-tenant`). Self-hosted deployments keep the default (off) until they set it on both.
