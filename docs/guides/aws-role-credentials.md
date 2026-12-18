# Read AWS monitoring data from an agent

Create a native credential with an IAM role ARN. The sandbox gets a placeholder. camelRun issues a 30-second
ES256 identity token, exchanges it with [AWS STS](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRoleWithWebIdentity.html)
in us-east-1, and signs the request at the HTTPS gateway. The tenant's Durable Object shares one 15-minute
session per credential in memory and renews it on demand in the last minute. The JWT and AWS secret key
never go to the sandbox. No long-lived AWS keys are required.

The deployment must have [workload signing enabled](../operations/deploy-your-own-cloudflare.md#secrets)
with a public HTTPS issuer on port 443. A missing issuer or signing key returns `503 wag_unavailable`.

## 1. Choose a role name and create the camelRun credential

This example uses account `123456789012`, role `Monitor`, region `us-east-1` and bucket `my-alb-logs`.
Substitute your own values. The role can be created after this step. Saving does not call AWS.

```sh
camelrun v3 credentials put monitor --yes --json \
  --aws-role-arn arn:aws:iam::123456789012:role/Monitor \
  --env-name AWS_ACCESS_KEY_ID \
  --allowed-hosts cloudtrail.us-east-1.amazonaws.com,guardduty.us-east-1.amazonaws.com,monitoring.us-east-1.amazonaws.com,my-alb-logs.s3.us-east-1.amazonaws.com
```

Or open **Integrations → Credentials → camelRun credentials**, create an **AWS IAM role (OIDC)**,
and open its details. REST accepts the same settings on `PUT /v2/credentials/monitor` and
`PUT /v3/credentials/monitor`. On hosted MCP use v3 `put_credential` or v2 `credentials_write`
with `action: "put_credential"`. Both require `confirm: true`. Omit `value` and `inject`.

Copy the three `awsOidc` fields from the response. You can retrieve them with
`camelrun v3 credentials get monitor --json`. The issuer identifies your tenant on hosted
camelRun. The subject identifies this credential. **Every agent using this credential shares its IAM
permissions**, including children that inherit it. For separate trust or CloudTrail attribution, use
a separate credential for each agent and pin each subject in IAM.

## 2. Register the issuer in AWS IAM

In the role's account, open **IAM → Identity providers → Add provider → OpenID Connect**.
Follow the [IAM registration instructions](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html).

- Set **Provider URL** to the exact `awsOidc.issuer`, including the path.
  On hosted camelRun this is `https://run.camelai.com/v2/issuers/iss_…`. Do not append a slash or the discovery path.
- Set **Audience** to `sts.amazonaws.com` (`awsOidc.audience`).
- Add the provider once per issuer. If it already exists, add the audience to it if needed.
  Discovery is at `<issuer>/.well-known/openid-configuration`, and the public keys are at `<issuer>/jwks.json`.

## 3. Create the role and restrict its trust

In **IAM → Roles → Create role → Custom trust policy**, paste the following after replacing
`123456789012` with your account, **all three** occurrences of `run.camelai.com/v2/issuers/iss_REPLACE`
with the issuer minus `https://`, and `aws:credential:crd_REPLACE` with the entire `awsOidc.subject`.
Keep both exact conditions. Name the role `Monitor` to match step 1.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::123456789012:oidc-provider/run.camelai.com/v2/issuers/iss_REPLACE"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "run.camelai.com/v2/issuers/iss_REPLACE:aud": "sts.amazonaws.com",
        "run.camelai.com/v2/issuers/iss_REPLACE:sub": "aws:credential:crd_REPLACE"
      }
    }
  }]
}
```

## 4. Add only the read permissions needed

Under **Monitor → Permissions → Add permissions → Create inline policy → JSON**, use this example.
Replace the bucket and the log key prefix in both S3 statements. Include any configured prefix before
`AWSLogs/`. The [S3 list condition](https://docs.aws.amazon.com/AmazonS3/latest/userguide/amazon-s3-policy-keys.html)
requires the client to pass the prefix. Remove any unused actions. The role's policy controls actions
and resources. Host restrictions alone do not make access read-only.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "cloudtrail:LookupEvents",
        "guardduty:ListDetectors",
        "guardduty:ListFindings",
        "guardduty:GetFindings",
        "cloudwatch:DescribeAlarms"
      ],
      "Resource": "*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "us-east-1" } }
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::my-alb-logs",
      "Condition": { "StringLike": { "s3:prefix": "AWSLogs/123456789012/elasticloadbalancing/us-east-1/*" } }
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::my-alb-logs/AWSLogs/123456789012/elasticloadbalancing/us-east-1/*"
    }
  ]
}
```

## 5. Attach and use it

```sh
camelrun v3 agents update monitor-agent --credentials '["monitor"]'
```

This replaces the agent's credential list. Include other keys to keep them. Start a new session.
If you restrict the agent's network, allow the service hosts from step 1. STS runs outside the sandbox.
See [attachment rules](proxied-credentials.md#attach) for v2, definitions and delegation.

In a sandbox with the AWS CLI installed, use the placeholder as the access key ID. A dummy secret lets
the SDK construct its usual header. Clients that enforce an AWS key format locally may reject the placeholder. The gateway discards that signature and signs with the role session.

```sh
export AWS_SECRET_ACCESS_KEY=unused AWS_DEFAULT_REGION=us-east-1
export AWS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
export AWS_S3_US_EAST_1_REGIONAL_ENDPOINT=regional
aws cloudtrail lookup-events --max-results 10 --no-paginate
aws guardduty list-detectors
aws cloudwatch describe-alarms
aws s3api list-objects-v2 --bucket my-alb-logs --prefix AWSLogs/123456789012/elasticloadbalancing/us-east-1/
```

For a direct HTTPS call, send the placeholder as a bearer value.

```sh
curl -fsS -H "Authorization: Bearer $AWS_ACCESS_KEY_ID" https://guardduty.us-east-1.amazonaws.com/detector
```

- Only exact commercial AWS API hosts for CloudTrail, GuardDuty, CloudWatch (`monitoring`) and S3
  are supported. Add each region separately. For S3 use `bucket.s3.REGION.amazonaws.com` or
  `s3.REGION.amazonaws.com` for path-style requests. Global S3 hosts sign in us-east-1.
  Use path-style for buckets with dots. No wildcards, custom endpoints, FIPS or dual-stack.
- Use one credential per signed request, HTTPS on port 443, and request bodies up to 8 MiB.
  No presigned URLs, streaming signatures, git helpers or MCP bearer auth. Responses can stream.
  A signing or STS failure returns 502. AWS errors (400 and above) keep their status with an empty
  body because diagnostics can include signed headers. Check the issuer, subject, audience, role ARN,
  endpoint, and IAM permissions. CloudTrail session names use `camelrun-<credential id>`.
- Host changes and deletion take effect on the next request, including cached sessions. Use a tenant
  API key to edit hosts. To change the role, create another credential. Recreating a key changes its
  subject. Update IAM trust and reattach it. Removing IAM trust alone can leave existing STS sessions
  active until expiry.
