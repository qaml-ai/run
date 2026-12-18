import { parseSigV4Authorization, PRESIGN_PARAMS, signSigV4, type AwsCredentials } from "../compat/agentcore/sigv4.ts";

// Only AWS API hosts. A wildcard over amazonaws.com would include arbitrary customer applications.
// Virtual-hosted S3 over TLS supports one bucket label. Dotted buckets can use path-style addressing.
const ENDPOINT = /^(?:([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\.)?(cloudtrail|guardduty|monitoring|s3)(?:\.([a-z]+-[a-z]+-\d+))?\.amazonaws\.com$/;
const REGIONS = new Set([
  "us-east-1", "us-east-2", "us-west-1", "us-west-2", "af-south-1",
  "ap-east-1", "ap-east-2", "ap-northeast-1", "ap-northeast-2", "ap-northeast-3", "ap-south-1", "ap-south-2",
  "ap-southeast-1", "ap-southeast-2", "ap-southeast-3", "ap-southeast-4", "ap-southeast-5", "ap-southeast-6", "ap-southeast-7",
  "ca-central-1", "ca-west-1", "eu-central-1", "eu-central-2", "eu-north-1", "eu-south-1", "eu-south-2",
  "eu-west-1", "eu-west-2", "eu-west-3", "il-central-1", "me-central-1", "me-south-1", "mx-central-1", "sa-east-1",
]);

/** Used both when saving allowedHosts and at egress, after matching the exact credential host. */
export function awsEndpoint(host: string): { service: string; region: string } | null {
  const match = ENDPOINT.exec(host);
  if (!match) return null;
  const [, bucket, service, region] = match;
  if (service !== "s3" && (bucket || !region)) return null;
  if (region && !REGIONS.has(region)) return null;
  return { service, region: region ?? "us-east-1" };
}

const QUERY_AUTH = new Set([...PRESIGN_PARAMS, "X-Amz-Expires", "AWSAccessKeyId", "Signature"].map(k => k.toLowerCase()));
const STABLE_HEADERS = new Set([
  "accept", "content-type", "content-md5", "content-encoding", "content-disposition", "content-language",
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since", "range", "smithy-protocol",
]);

/**
 * The placeholder selects a role. The sandbox can use it as a bearer value or as an SDK access
 * key with a dummy secret. Its signature is discarded. Only the destination determines the scope.
 * Check the whole request before obtaining an STS session.
 */
export async function signAwsRequest(
  request: Request,
  body: Uint8Array | null,
  placeholder: string,
  credentials: () => Promise<AwsCredentials>,
): Promise<Request> {
  const url = new URL(request.url);
  const scope = awsEndpoint(url.hostname);
  if (!scope || url.protocol !== "https:" || url.port || url.username || url.password) throw new Error("Invalid AWS endpoint");
  if (!/^(GET|HEAD|POST|PUT|DELETE|PATCH)$/.test(request.method)) throw new Error("Unsupported AWS method");
  const auth = request.headers.get("authorization") ?? "";
  if (auth !== `Bearer ${placeholder}`) {
    const sdk = parseSigV4Authorization(auth);
    if (!sdk || sdk.accessKeyId !== placeholder || sdk.service !== scope.service || sdk.region !== scope.region) {
      throw new Error("Invalid AWS authorization");
    }
  }
  for (const key of url.searchParams.keys()) {
    if (QUERY_AUTH.has(key.toLowerCase())) throw new Error("Presigned AWS requests are unsupported");
  }
  if ((request.body && !body) || /streaming-/i.test(request.headers.get("x-amz-content-sha256") ?? "") ||
      /aws-chunked/i.test(request.headers.get("content-encoding") ?? "") || request.headers.has("x-amz-trailer") ||
      request.headers.has("x-amz-decoded-content-length")) {
    throw new Error("AWS signing requires a buffered payload");
  }

  // Rebuild from protocol headers only. fetch supplies Host and Content-Length. The signer
  // overwrites the client date, payload hash and security token with the gateway's own.
  const headers: Record<string, string> = {};
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (key === "x-amz-region-set") continue; // SigV4a
    if (key.startsWith("x-amz-") || STABLE_HEADERS.has(key)) headers[key] = value;
  }
  const session = await credentials();
  if (!session.sessionToken) throw new Error("Missing AWS session");
  const signed = await signSigV4({ ...scope, method: request.method, url, headers, body: body ?? undefined, credentials: session });
  return new Request(url, { method: request.method, headers: signed, body, redirect: "manual" });
}
