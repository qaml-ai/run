import assert from "node:assert/strict";
import test from "node:test";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "./helpers/agentcore-harness.ts";
import { parseAmzDate } from "../worker/src/compat/agentcore/sigv4.ts";
import { awsEndpoint, signAwsRequest } from "../worker/src/credentials/aws-sign.ts";

const ph = `camelrun_ph_${"a".repeat(43)}`;
const session = { accessKeyId: "test-access-id", secretAccessKey: "local-test-only", sessionToken: "test-session" };

test("AWS roles only sign exact commercial AWS API endpoints", () => {
  for (const service of ["cloudtrail", "guardduty", "monitoring", "s3"]) {
    assert.deepEqual(awsEndpoint(`${service}.ap-southeast-2.amazonaws.com`), { service, region: "ap-southeast-2" });
  }
  for (const host of ["s3.amazonaws.com", "my-logs.s3.amazonaws.com", "my-logs.s3.us-east-1.amazonaws.com"]) {
    assert.deepEqual(awsEndpoint(host), { service: "s3", region: "us-east-1" });
  }
  for (const host of [
    "*.amazonaws.com", "*.s3.us-east-1.amazonaws.com", "cloudtrail.amazonaws.com", "cloudtrail.us-west-9.amazonaws.com",
    "logs.cloudtrail.us-west-1.amazonaws.com", "cloudtrail.us-west-1.amazonaws.com.example.org", "bucket.s3-website-us-east-1.amazonaws.com",
    "s3.amazonaws.com.", "s3.us-gov-east-1.amazonaws.com", "my.app.s3.us-west-1.amazonaws.com",
    "sts.us-east-1.amazonaws.com", "app.execute-api.us-east-1.amazonaws.com", "example.lambda-url.us-east-1.on.aws",
  ]) assert.equal(awsEndpoint(host), null, host);
});

test("AWS egress agrees with the SDK on encoded S3 keys, queries and binary payloads", async () => {
  const cases: Array<{
    service: string; host: string; path: string;
    headers?: Record<string, string>; query?: Record<string, string>; body?: Uint8Array;
  }> = [
    { service: "s3", host: "logs.s3.eu-west-1.amazonaws.com", path: "/logs//a%20b%2Bc.gz", headers: { range: "bytes=0-10" } },
    { service: "s3", host: "s3.eu-west-1.amazonaws.com", path: "/logs", query: { prefix: "folder/a b", "list-type": "2" } },
    { service: "monitoring", host: "monitoring.eu-west-1.amazonaws.com", path: "/service/CloudWatch/operation/DescribeAlarms",
      headers: { "smithy-protocol": "rpc-v2-cbor", "content-type": "application/cbor" }, body: new Uint8Array([0xbf, 0xff]) },
    { service: "cloudtrail", host: "cloudtrail.eu-west-1.amazonaws.com", path: "/",
      headers: { "x-amz-target": "com.amazonaws.cloudtrail.v20131101.CloudTrail_20131101.LookupEvents", "content-type": "application/x-amz-json-1.1" },
      body: new TextEncoder().encode("{}") },
    { service: "guardduty", host: "guardduty.eu-west-1.amazonaws.com", path: "/detector", query: { maxResults: "10" } },
  ];
  for (const { service, host, path, headers, query, body } of cases) {
    const method = body ? "POST" : "GET";
    const params = { region: "eu-west-1", service, sha256: Sha256, uriEscapePath: service !== "s3", applyChecksum: true };
    const sdk = new SignatureV4({ ...params, credentials: { accessKeyId: ph, secretAccessKey: "dummy" } });
    const input = { method, protocol: "https:", hostname: host, path, query: query ?? {}, headers: { host, ...headers }, body };
    const client = await sdk.sign(input);
    const url = new URL(`https://${host}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const request = new Request(url, { method, body, headers: {
      ...client.headers, host: "untrusted.example", connection: "keep-alive", "x-amz-security-token": "stale",
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "x-amz-date": "20000101T000000Z", "x-amz-region-set": "*",
    } });
    const signed = await signAwsRequest(request, body ?? null, ph, async () => session);
    const signingDate = new Date(parseAmzDate(signed.headers.get("x-amz-date")!));
    const signer = new SignatureV4({ ...params, credentials: session });
    const expected = await signer.sign(input, { signingDate });
    assert.equal(signed.headers.get("authorization"), expected.headers.authorization, path);
    assert.equal(signed.headers.get("x-amz-security-token"), session.sessionToken);
    assert.equal(signed.headers.has("host"), false);
    assert.equal(signed.headers.has("connection"), false);
    assert.equal(signed.headers.has("x-amz-region-set"), false);
    assert.equal(signed.url, url.href);
    assert.equal(signed.redirect, "manual");
    assert.deepEqual(new Uint8Array(await signed.arrayBuffer()), body ?? new Uint8Array());
  }
});

test("AWS bearer signing rejects invalid authorization, query auth and streaming before asking for a session", async () => {
  const url = "https://s3.eu-west-1.amazonaws.com";
  const bearer = `Bearer ${ph}`;
  const sdk = `AWS4-HMAC-SHA256 Credential=${ph}/20261218/eu-west-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=${"0".repeat(64)}`;
  const request = (href = url, authorization = bearer, headers = {}) => new Request(href, { headers: { authorization, ...headers } });
  let calls = 0;
  const sign = (req: Request) => signAwsRequest(req, null, ph, async () => { calls++; return session; });
  for (const req of [
    request("http://s3.amazonaws.com"), request(`${url}:444`), request("https://example.org"),
    request(url, `${bearer}0`), request(url, `${sdk}, ${bearer}`), request(url, sdk.replace(ph, `${ph}0`)),
    request(url, sdk.replace("eu-west-1", "us-west-2")), request(url, sdk.replace("/s3/", "/cloudtrail/")),
    request(`${url}?x-amz-signature=abc`), request(`${url}?X-Amz-%43redential=id`), request(`${url}?AWSAccessKeyId=id`),
    request(url, bearer, { "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD" }),
    request(url, bearer, { "content-encoding": "aws-chunked" }),
    new Request(url, { method: "OPTIONS", headers: { authorization: bearer } }),
    new Request(url, { method: "POST", headers: { authorization: bearer }, body: "unbuffered" }),
  ]) await assert.rejects(sign(req));
  assert.equal(calls, 0);
  const signed = await sign(request());
  assert.match(signed.headers.get("authorization")!, /^AWS4-HMAC-SHA256 Credential=test-access-id\/\d{8}\/eu-west-1\/s3\//);
  assert.equal(calls, 1);
});
