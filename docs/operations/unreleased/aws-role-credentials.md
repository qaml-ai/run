### AWS IAM roles for agent requests

Create an AWS role credential in Integrations → Credentials, with `camelrun v3 credentials put`,
through hosted MCP or with `PUT /v2/credentials/:key` or `PUT /v3/credentials/:key`. The gateway signs
requests to exact CloudTrail, GuardDuty, CloudWatch and S3 endpoints. See `docs/guides/aws-role-credentials.md`
for the OIDC trust policy and a read-only example.

Config changes: reuses `WAG_ISSUER_BASE_URL`, `WAG_ISSUER_MODE` and `WAG_SIGNING_PRIVATE_JWK`.
The production API and tenant configs set the same HTTPS issuer base in tenant mode.
An operator must set the same signing key on both scripts before deploying these settings.
No AWS access keys are needed.
