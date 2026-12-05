/**
 * AWS Bedrock AgentCore compatibility (v2/worker/src/compat/agentcore):
 *  1. the Memory API driven by the real AWS SDK for JavaScript v3, pointed at the Miniflare worker and signing with
 *     a camelRun-issued SigV4 access key;
 *  2. cross-tenant isolation of the facade, its access keys and importer output;
 *  3. the importer against a fake AWS (Miniflare outbound service): translation, the report, SigV4 on the way out,
 *     and credential hygiene (never in responses, storage or logs; only https://*.amazonaws.com);
 *  4. importer limits and hostile upstreams: streamed oversized bodies and responses, redirects, repeated cursors,
 *     page limits, and two AWS sources whose memory names, actors and sessions collide.
 * The fake answers by region: us-east-1 is the main account; us-west-2, eu-west-1, ap-south-1 and ca-central-1 are
 * the colliding, same-id, hostile and oversized-STS sources.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHash, createHmac } from "node:crypto";
import { Miniflare } from "miniflare";
import {
  BatchCreateMemoryRecordsCommand,
  BatchDeleteMemoryRecordsCommand,
  BedrockAgentCoreClient,
  CreateEventCommand,
  DeleteEventCommand,
  GetEventCommand,
  InvokeAgentRuntimeCommand,
  ListActorsCommand,
  ListEventsCommand,
  ListMemoryRecordsCommand,
  ListSessionsCommand,
  RetrieveMemoryRecordsCommand,
} from "@aws-sdk/client-bedrock-agentcore";
import {
  BedrockAgentCoreControlClient,
  CreateMemoryCommand,
  GetMemoryCommand,
  ListMemoriesCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";
import { SignatureV4 } from "@smithy/signature-v4";
import { CamelRun } from "../sdk/src/index.ts";
import { walkFiles } from "./helpers/agentcore-harness.ts";

const MfResponse = Response;

function toBuffer(v: string | ArrayBuffer | ArrayBufferView): Buffer {
  if (typeof v === "string") return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return Buffer.from(v);
}

/** Minimal `@aws-crypto` Checksum over node:crypto, for @smithy/signature-v4. */
class Sha256 {
  private readonly h;
  constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
    this.h = secret === undefined ? createHash("sha256") : createHmac("sha256", toBuffer(secret));
  }
  update(data: string | ArrayBuffer | ArrayBufferView) { this.h.update(toBuffer(data)); }
  async digest() { return new Uint8Array(this.h.digest()); }
  reset() {}
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      modules[entry] = { type: "wasm", contents: new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

/** A file's bytes, or "" when it is gone: SQLite removes a `-wal`/`-shm` file between the listing and the read. */
function readIfPresent(file: string): string {
  try {
    return readFileSync(file).toString("latin1");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

// ---------------- fake AWS ----------------

const LONG_TERM = { accessKeyId: "AKIAFAKELONGTERM0001", secretAccessKey: "longTermSecretValue/abcdefghijklmnopqrstu" };
const STS_SESSION = { accessKeyId: "ASIAFAKEASSUMED00001", secretAccessKey: "assumedSecretValue/zyxwvutsrqponmlkjihgf", sessionToken: "FwoGZXIvYXdzEAssumedSessionTokenValue0123456789" };
const DIRECT_SESSION = { accessKeyId: "ASIAFAKEDIRECT000001", secretAccessKey: "directSecretValue/0123456789abcdefghijklm", sessionToken: "FwoGZXIvYXdzEDirectSessionTokenValue9876543210" };
const ENV_SECRET = "sk_live_ENVSECRETVALUE123";
const HEADER_SECRET = "hdrsecret-abcdef-123456";
const ALL_SECRETS = [LONG_TERM.secretAccessKey, STS_SESSION.secretAccessKey, STS_SESSION.sessionToken, DIRECT_SESSION.secretAccessKey, DIRECT_SESSION.sessionToken, ENV_SECRET, HEADER_SECRET];

const secrets: Record<string, string> = {
  [LONG_TERM.accessKeyId]: LONG_TERM.secretAccessKey,
  [STS_SESSION.accessKeyId]: STS_SESSION.secretAccessKey,
  [DIRECT_SESSION.accessKeyId]: DIRECT_SESSION.secretAccessKey,
};

interface Seen { url: string; method: string; accessKeyId: string | null; securityToken: string | null; signatureOk: boolean }
const seen: Seen[] = [];

async function checkSignature(req: Request, body: string): Promise<{ akid: string | null; ok: boolean }> {
  const auth = req.headers.get("authorization") ?? "";
  const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})/.exec(auth);
  if (!m) return { akid: null, ok: false };
  const [, akid, , region, service, signedHeaders, signature] = m;
  const secret = secrets[akid!];
  if (!secret) return { akid: akid!, ok: false };
  const url = new URL(req.url);
  const headers: Record<string, string> = {};
  for (const name of signedHeaders!.split(";")) headers[name] = name === "host" ? url.host : req.headers.get(name) ?? "";
  const amzDate = headers["x-amz-date"]!;
  const signer = new SignatureV4({
    credentials: { accessKeyId: akid!, secretAccessKey: secret, sessionToken: headers["x-amz-security-token"] || undefined },
    region: region!, service: service!, sha256: Sha256, uriEscapePath: true, applyChecksum: true,
  });
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => { query[k] = v; });
  const signed = await signer.sign(
    { method: req.method, protocol: "https:", hostname: url.hostname, path: url.pathname, query, headers: { ...headers }, body } as never,
    { signingDate: new Date(Date.UTC(+amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8), +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15))) },
  );
  const expected = /Signature=([0-9a-f]{64})/.exec(String((signed as unknown as { headers: Record<string, string> }).headers.authorization))?.[1];
  return { akid: akid!, ok: expected === signature };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new MfResponse(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const strands = (role: "user" | "assistant", content: unknown[]) => JSON.stringify({ message: { role, content }, message_id: 0 });

const EVENTS_PAGE_1 = [
  // newest first, as AgentCore returns them
  { memoryId: "support_mem-AbCdEf1234", actorId: "user-1", sessionId: "sess-1", eventId: "1764000004000#aa04", eventTimestamp: 1764000004, payload: [{ conversational: { role: "ASSISTANT", content: { text: strands("assistant", [{ text: "Your order 42 ships tomorrow." }]) } } }] },
  { memoryId: "support_mem-AbCdEf1234", actorId: "user-1", sessionId: "sess-1", eventId: "1764000003000#aa03", eventTimestamp: 1764000003, payload: [{ conversational: { role: "USER", content: { text: strands("user", [{ toolResult: { toolUseId: "tu1", status: "success", content: [{ text: "{\"status\":\"packed\"}" }] } }]) } } }] },
];
const EVENTS_PAGE_2 = [
  { memoryId: "support_mem-AbCdEf1234", actorId: "user-1", sessionId: "sess-1", eventId: "1764000002000#aa02", eventTimestamp: 1764000002, payload: [{ conversational: { role: "ASSISTANT", content: { text: strands("assistant", [{ text: "Let me check." }, { toolUse: { toolUseId: "tu1", name: "lookup_order", input: { id: 42 } } }]) } } }] },
  { memoryId: "support_mem-AbCdEf1234", actorId: "user-1", sessionId: "sess-1", eventId: "1764000001000#aa01", eventTimestamp: 1764000001, payload: [{ conversational: { role: "USER", content: { text: "Where is order 42?" } } }], metadata: { channel: { stringValue: "web" } } },
];

const fakeErrors: string[] = [];
async function fakeAws(req: Request): Promise<Response> {
  try {
    return await fakeAwsInner(req);
  } catch (err) {
    fakeErrors.push(String((err as Error)?.stack ?? err));
    throw err;
  }
}

/** A body of `bytes` bytes streamed in 1 MiB chunks, with no Content-Length. */
function streamed(bytes: number, status = 200): Response {
  let sent = 0;
  const chunk = new Uint8Array(1024 * 1024).fill(0x61);
  return new MfResponse(new ReadableStream({
    pull(c) {
      if (sent >= bytes) { c.close(); return; }
      const n = Math.min(chunk.byteLength, bytes - sent);
      c.enqueue(n === chunk.byteLength ? chunk : chunk.slice(0, n));
      sent += n;
    },
  }), { status, headers: { "content-type": "application/json" } });
}

const WEST_ACCOUNT = "210987654321";
let recordCursor = 0;

/** The sources other than us-east-1 (see the file comment). */
function fakeOtherRegion(region: string, host: string, method: string, p: string, parsed: Record<string, unknown>): Response | null {
  const arn = (r: string, id: string) => `arn:aws:bedrock-agentcore:${r}:${WEST_ACCOUNT}:memory/${id}`;
  if (region === "ca-central-1" && host === "sts") return streamed(200 * 1024);
  if (region === "us-west-2" || region === "eu-west-1") {
    const id = region === "us-west-2" ? "support_mem-WestWest99" : "support_mem-AbCdEf1234";
    if (host === "bedrock-agentcore-control" && method === "POST" && p === "/memories/") return json({ memories: [{ id, arn: arn(region, id), status: "ACTIVE", createdAt: 1, updatedAt: 1 }] });
    if (host === "bedrock-agentcore-control" && p === `/memories/${id}/details`) return json({ memory: { id, arn: arn(region, id), name: "support_mem", eventExpiryDuration: 30, status: "ACTIVE", createdAt: 1, updatedAt: 1, strategies: [] } });
    const mem = `/memories/${id}`;
    if (p === `${mem}/actors`) return json({ actorSummaries: [{ actorId: "user-1" }] });
    if (p === `${mem}/actor/user-1/sessions`) return json({ sessionSummaries: [{ sessionId: "sess-1", actorId: "user-1", createdAt: 1764000001 }] });
    if (p === `${mem}/actor/user-1/sessions/sess-1`) return json({ events: [
      { memoryId: id, actorId: "user-1", sessionId: "sess-1", eventId: "1764000006000#bb02", eventTimestamp: 1764000006, payload: [{ conversational: { role: "ASSISTANT", content: { text: "West answer." } } }] },
      { memoryId: id, actorId: "user-1", sessionId: "sess-1", eventId: "1764000005000#bb01", eventTimestamp: 1764000005, payload: [{ conversational: { role: "USER", content: { text: "West coast question?" } } }] },
    ] });
    if (p === `${mem}/memoryRecords`) return json({ memoryRecordSummaries: [{ memoryRecordId: "mem-1111111111111111111111111111111111111", content: { text: "West user prefers SMS." }, memoryStrategyId: "facts", namespaces: ["/users/user-1/facts"], createdAt: 1764000020 }] });
  }
  if (region === "sa-east-1") {
    // Records pages of 100 x 16,000 characters (about 1.6 MB each), with a new cursor forever.
    const id = "budget_mem-BudgetBud01";
    if (host === "bedrock-agentcore-control" && method === "POST" && p === "/memories/") return json({ memories: [{ id, arn: arn(region, id), status: "ACTIVE", createdAt: 1, updatedAt: 1 }] });
    if (host === "bedrock-agentcore-control" && p === `/memories/${id}/details`) return json({ memory: { id, arn: arn(region, id), name: "budget_mem", eventExpiryDuration: 30, status: "ACTIVE", createdAt: 1, updatedAt: 1, strategies: [] } });
    if (p === `/memories/${id}/actors`) return json({ actorSummaries: [] });
    if (p === `/memories/${id}/memoryRecords`) {
      const n = parsed.nextToken ? Number(String(parsed.nextToken).slice(1)) : 0;
      const text = "r".repeat(16_000);
      return json({ memoryRecordSummaries: Array.from({ length: 100 }, (_, j) => ({ memoryRecordId: `mem-${String(n * 100 + j).padStart(36, "0")}`, content: { text }, memoryStrategyId: "s", namespaces: ["/b/"], createdAt: 1764000000 })), nextToken: `p${n + 1}` });
    }
  }
  if (region === "ap-south-1") {
    const id = "loop_mem-LoopLoop01";
    if (host === "bedrock-agentcore-control") {
      if (method === "GET" && p === "/gateways/") return new MfResponse("", { status: 302, headers: { location: "https://evil.example.com/steal" } });
      if (method === "POST" && p === "/runtimes/") return streamed(17 * 1024 * 1024);
      if (method === "GET" && p === "/harnesses") return json({ harnesses: [] });
      if (method === "POST" && p === "/memories/") return json({ memories: [{ id, arn: arn(region, id), status: "ACTIVE", createdAt: 1, updatedAt: 1 }] });
      if (p === `/memories/${id}/details`) return json({ memory: { id, arn: arn(region, id), name: "loop_mem", eventExpiryDuration: 30, status: "ACTIVE", createdAt: 1, updatedAt: 1, strategies: [] } });
    }
    const mem = `/memories/${id}`;
    // Actors and events hand back the cursor they were given; records hand out a new cursor forever.
    if (p === `${mem}/actors`) return json(parsed.nextToken ? { actorSummaries: [], nextToken: "again" } : { actorSummaries: [{ actorId: "user-1" }], nextToken: "again" });
    if (p === `${mem}/actor/user-1/sessions`) return json({ sessionSummaries: [{ sessionId: "sess-1", actorId: "user-1", createdAt: 1764000001 }] });
    if (p === `${mem}/actor/user-1/sessions/sess-1`) {
      const n = parsed.nextToken ? 2 : 1;
      return json({ events: [{ memoryId: id, actorId: "user-1", sessionId: "sess-1", eventId: `176400000${n}000#cc0${n}`, eventTimestamp: 1764000000 + n, payload: [{ conversational: { role: "USER", content: { text: `loop ${n}` } } }] }], nextToken: "same-cursor" });
    }
    if (p === `${mem}/memoryRecords`) return json({ memoryRecordSummaries: [], nextToken: `n${++recordCursor}` });
  }
  return null;
}

async function fakeAwsInner(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const sig = await checkSignature(req, body);
  seen.push({ url: req.url, method: req.method, accessKeyId: sig.akid, securityToken: req.headers.get("x-amz-security-token"), signatureOk: sig.ok });
  if (!url.hostname.endsWith(".amazonaws.com") || url.protocol !== "https:") return new MfResponse("not aws", { status: 599 });
  if (!sig.ok) return json({ message: "The request signature we calculated does not match" }, 403, { "x-amzn-errortype": "InvalidSignatureException" });
  const host = url.hostname.split(".")[0]!;
  const region = url.hostname.split(".")[1]!;
  const p = url.pathname;
  if (region !== "us-east-1") {
    const other = fakeOtherRegion(region, host, req.method, p, body && host !== "sts" ? (JSON.parse(body) as Record<string, unknown>) : {});
    return other ?? json({ message: `fake aws: no route ${req.method} ${url.host}${p}` }, 404, { "x-amzn-errortype": "ResourceNotFoundException" });
  }
  if (host === "sts") {
    const form = new URLSearchParams(body);
    if (form.get("Action") !== "AssumeRole" || form.get("DurationSeconds") !== "900") return new MfResponse("<ErrorResponse><Error><Code>ValidationError</Code><Message>bad</Message></Error></ErrorResponse>", { status: 400 });
    return new MfResponse(`<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>${STS_SESSION.accessKeyId}</AccessKeyId><SecretAccessKey>${STS_SESSION.secretAccessKey}</SecretAccessKey><SessionToken>${STS_SESSION.sessionToken}</SessionToken><Expiration>2026-12-01T12:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`, { status: 200, headers: { "content-type": "text/xml" } });
  }
  if (host === "bedrock-agentcore-control") {
    if (req.method === "GET" && p === "/gateways/") return json({ items: [{ gatewayId: "gw1-abcdefghij", name: "tools", status: "READY", createdAt: 1, updatedAt: 1, authorizerType: "CUSTOM_JWT" }] });
    if (req.method === "GET" && p === "/gateways/gw1-abcdefghij/") return json({ gatewayArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:gateway/gw1-abcdefghij", gatewayId: "gw1-abcdefghij", gatewayUrl: "https://gw1-abcdefghij.gateway.bedrock-agentcore.us-east-1.amazonaws.com/mcp", name: "tools", status: "READY", authorizerType: "CUSTOM_JWT", createdAt: 1, updatedAt: 1 });
    if (req.method === "GET" && p === "/gateways/gw1-abcdefghij/targets/") return json({ items: [{ targetId: "t1", name: "orders" }, { targetId: "t2", name: "billing" }, { targetId: "t3", name: "broken" }] });
    if (req.method === "GET" && p === "/gateways/gw1-abcdefghij/targets/t1/") return json({ targetId: "t1", name: "orders", gatewayArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:gateway/gw1-abcdefghij", targetConfiguration: { mcp: { mcpServer: { endpoint: "https://mcp.orders.example.com/mcp" } } }, credentialProviderConfigurations: [{ credentialProviderType: "OAUTH" }] });
    if (req.method === "GET" && p === "/gateways/gw1-abcdefghij/targets/t2/") return json({ targetId: "t2", name: "billing", targetConfiguration: { mcp: { lambda: { lambdaArn: "arn:aws:lambda:us-east-1:123456789012:function:billing" } } }, credentialProviderConfigurations: [{ credentialProviderType: "GATEWAY_IAM_ROLE" }] });
    // An upstream error that echoes the caller's credentials must not leak them.
    if (req.method === "GET" && p === "/gateways/gw1-abcdefghij/targets/t3/") return json({ message: `Denied for ${sig.akid} secret=${secrets[sig.akid!]} token=${req.headers.get("x-amz-security-token")}` }, 403, { "x-amzn-errortype": "AccessDeniedException" });
    if (req.method === "POST" && p === "/runtimes/") return json({ agentRuntimes: [{ agentRuntimeId: "support_agent-AbCdEf1234", agentRuntimeName: "support_agent", agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/support_agent-AbCdEf1234", agentRuntimeVersion: "3", status: "READY" }] });
    if (req.method === "GET" && p === "/runtimes/support_agent-AbCdEf1234/") return json({
      agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/support_agent-AbCdEf1234", agentRuntimeName: "support_agent", agentRuntimeId: "support_agent-AbCdEf1234", agentRuntimeVersion: "3",
      agentRuntimeArtifact: { containerConfiguration: { containerUri: "123456789012.dkr.ecr.us-east-1.amazonaws.com/support:latest" } },
      protocolConfiguration: { serverProtocol: "HTTP" }, networkConfiguration: { networkMode: "PUBLIC" },
      environmentVariables: { MODEL_ID: "us.anthropic.claude-sonnet-4-5-v1:0", SYSTEM_PROMPT: "You are Acme support. Be brief.", STRIPE_KEY: ENV_SECRET },
      authorizerConfiguration: { customJWTAuthorizer: { discoveryUrl: "https://cognito-idp.us-east-1.amazonaws.com/pool/.well-known/openid-configuration", allowedClients: ["abc"] } },
      roleArn: "arn:aws:iam::123456789012:role/rt", status: "READY", createdAt: 1, lastUpdatedAt: 1, lifecycleConfiguration: {},
    });
    if (req.method === "GET" && p === "/harnesses") return json({ harnesses: [{ harnessId: "triage-ZyXwVu9876", harnessName: "triage", arn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/triage-ZyXwVu9876", status: "READY", createdAt: 1, updatedAt: 1 }] });
    if (req.method === "GET" && p === "/harnesses/triage-ZyXwVu9876") return json({ harness: {
      harnessId: "triage-ZyXwVu9876", harnessName: "triage", arn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/triage-ZyXwVu9876", status: "READY",
      model: { bedrockModelConfig: { modelId: "us.anthropic.claude-haiku-4-5-v1:0" } },
      systemPrompt: [{ text: "Triage incoming tickets." }, { text: "Answer with a label." }],
      tools: [
        { type: "remote_mcp", name: "kb", config: { remoteMcp: { url: "https://kb.example.com/mcp", headers: { Authorization: `Bearer ${HEADER_SECRET}` } } } },
        { type: "agentcore_browser", name: "browser", config: { agentCoreBrowser: {} } },
        { type: "inline_function", name: "escalate", config: { inlineFunction: { description: "Escalate", inputSchema: { type: "object" } } } },
      ],
      skills: [], allowedTools: [], truncation: {}, environment: {}, executionRoleArn: "arn:aws:iam::123456789012:role/h", createdAt: 1, updatedAt: 1,
    } });
    if (req.method === "POST" && p === "/memories/") return json({ memories: [{ id: "support_mem-AbCdEf1234", arn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/support_mem-AbCdEf1234", status: "ACTIVE", createdAt: 1, updatedAt: 1 }] });
    if (req.method === "GET" && p === "/memories/support_mem-AbCdEf1234/details") return json({ memory: {
      id: "support_mem-AbCdEf1234", arn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/support_mem-AbCdEf1234", name: "support_mem", eventExpiryDuration: 30, status: "ACTIVE", createdAt: 1, updatedAt: 1,
      strategies: [{ strategyId: "facts-AbCdEf1234", name: "facts", type: "SEMANTIC", namespaces: ["/users/{actorId}/facts"], namespaceTemplates: ["/users/{actorId}/facts"] }],
    } });
  }
  if (host === "bedrock-agentcore") {
    const mem = "/memories/support_mem-AbCdEf1234";
    const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    if (p === `${mem}/actors`) return json({ actorSummaries: [{ actorId: "user-1" }] });
    if (p === `${mem}/actor/user-1/sessions`) return json({ sessionSummaries: [{ sessionId: "sess-1", actorId: "user-1", createdAt: 1764000001 }] });
    if (p === `${mem}/actor/user-1/sessions/sess-1`) {
      if (parsed.includePayloads !== true) return json({ message: "payloads expected" }, 400, { "x-amzn-errortype": "ValidationException" });
      return parsed.nextToken === "page2" ? json({ events: EVENTS_PAGE_2 }) : json({ events: EVENTS_PAGE_1, nextToken: "page2" });
    }
    if (p === `${mem}/memoryRecords`) {
      if (parsed.namespacePath !== "/users/") return json({ memoryRecordSummaries: [] });
      return json({ memoryRecordSummaries: [
        { memoryRecordId: "mem-0000000000000000000000000000000000001", content: { text: "User prefers email over phone." }, memoryStrategyId: "facts-AbCdEf1234", namespaces: ["/users/user-1/facts"], createdAt: 1764000010 },
        { memoryRecordId: "mem-0000000000000000000000000000000000002", content: { text: "User lives in Lisbon and ships to Porto." }, memoryStrategyId: "facts-AbCdEf1234", namespaces: ["/users/user-1/facts"], createdAt: 1764000011 },
      ] });
    }
  }
  return json({ message: `fake aws: no route ${req.method} ${url.host}${p}` }, 404, { "x-amzn-errortype": "ResourceNotFoundException" });
}

// ---------------- harness ----------------

interface Harness {
  mf: Miniflare;
  origin: string;
  persistDir: string;
  logs: string[];
  createTenant(name: string): Promise<{ tenantId: string; apiKey: string }>;
  fetch(path: string, init?: RequestInit & { bearer?: string }): Promise<Response>;
}

let harnessPromise: Promise<Harness> | null = null;
let disposeHarness: (() => Promise<void>) | null = null;

function harness(): Promise<Harness> {
  harnessPromise ??= (async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-agentcore-"));
    const workerOut = join(tmpDir, "worker");
    const persistDir = join(tmpDir, "do");
    execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
      cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") }, stdio: "pipe",
    });
    const adminSecret = "agentcore-admin-secret";
    const logs: string[] = [];
    const mf = new Miniflare({
      resourcePersistencePath: persistDir,
      handleStructuredLogs(log: unknown) { logs.push(JSON.stringify(log)); },
      workers: [{
        config: {
          name: "camelrun-worker-v2",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
            AgentCoreDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: adminSecret },
            VAULT_SECRET: { type: "text", value: "agentcore-vault-secret-32-bytes-minimum!!" },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
            TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
            AGENTCORE_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentCoreDO" },
            MEDIA_BUCKET: { type: "r2", name: "agentcore-compat-media" },
          },
        },
        dev: { outboundService: { type: "fetcher", handler: fakeAws as never } },
      }],
    } as never);
    const url = await mf.ready;
    const origin = url.origin;
    disposeHarness = async () => { await mf.dispose(); rmSync(tmpDir, { recursive: true, force: true }); };
    const h: Harness = {
      mf, origin, persistDir, logs,
      async createTenant(name) {
        const t = await CamelRun.createTenant({ baseUrl: origin, adminKey: adminSecret, name, initialCreditsUsd: 5 });
        return { tenantId: t.tenantId, apiKey: t.apiKey };
      },
      fetch(path, init = {}) {
        const headers = new Headers(init.headers);
        if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
        if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
        return fetch(`${origin}${path}`, { ...init, headers });
      },
    };
    return h;
  })();
  return harnessPromise;
}

test.after(async () => { await disposeHarness?.(); });

async function mintKey(h: Harness, apiKey: string, scopes?: string[]) {
  const res = await h.fetch("/v2/agentcore/access-keys", { method: "POST", bearer: apiKey, body: JSON.stringify({ name: "sdk", ...(scopes ? { scopes } : {}) }) });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()) as { accessKeyId: string; secretAccessKey: string; apiKeyId: string; endpoints: Record<string, string> };
}

function clients(h: Harness, key: { accessKeyId: string; secretAccessKey: string }) {
  const credentials = { accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey };
  return {
    data: new BedrockAgentCoreClient({ region: "us-east-1", endpoint: `${h.origin}/agentcore`, credentials, maxAttempts: 1 }),
    control: new BedrockAgentCoreControlClient({ region: "us-east-1", endpoint: `${h.origin}/agentcore/control`, credentials, maxAttempts: 1 }),
  };
}

async function rejects(p: Promise<unknown>, name: string, status: number) {
  try {
    await p;
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    assert.equal(e.name, name);
    assert.equal(e.$metadata?.httpStatusCode, status);
    return err;
  }
  assert.fail(`expected ${name}`);
}

const SESSION = "web-session-0001";

test("AgentCore Memory API works with the real AWS SDK v3 over SigV4 with a camelRun access key", async () => {
  const h = await harness();
  const a = await h.createTenant("agentcore-a");
  const key = await mintKey(h, a.apiKey);
  assert.match(key.accessKeyId, /^CRAK_/);
  assert.equal(key.endpoints.AWS_ENDPOINT_URL_BEDROCK_AGENTCORE, `${h.origin}/agentcore`);
  const { data, control } = clients(h, key);

  const created = await control.send(new CreateMemoryCommand({
    name: "chat_memory", eventExpiryDuration: 30,
    memoryStrategies: [{ semanticMemoryStrategy: { name: "facts", namespaces: ["/users/{actorId}/facts"] } }],
  }));
  const memoryId = created.memory!.id!;
  assert.match(memoryId, /^chat_memory-[A-Za-z0-9]{10}$/);
  assert.equal(created.memory!.status, "ACTIVE");
  assert.match(created.memory!.arn!, /^arn:aws:bedrock-agentcore:us-east-1:\d{12}:memory\/chat_memory-/);
  const got = await control.send(new GetMemoryCommand({ memoryId }));
  assert.equal(got.memory!.strategies![0]!.type, "SEMANTIC");
  assert.ok(got.memory!.createdAt instanceof Date);
  const listed = await control.send(new ListMemoriesCommand({}));
  assert.deepEqual(listed.memories!.map((m) => m.id), [memoryId]);
  await rejects(control.send(new CreateMemoryCommand({ name: "chat_memory", eventExpiryDuration: 30 })), "ConflictException", 409);

  // Short-term memory: events
  const t0 = new Date("2026-12-01T10:00:00Z");
  const e1 = await data.send(new CreateEventCommand({
    memoryId, actorId: "user-1", sessionId: SESSION, eventTimestamp: t0,
    payload: [{ conversational: { role: "USER", content: { text: "My name is Ana and I live in Lisbon." } } }],
    metadata: { channel: { stringValue: "web" } },
  }));
  assert.match(e1.event!.eventId!, /^\d+#[0-9a-f]+$/);
  const e2 = await data.send(new CreateEventCommand({
    memoryId, actorId: "user-1", sessionId: SESSION, eventTimestamp: new Date(t0.getTime() + 1000),
    payload: [{ conversational: { role: "ASSISTANT", content: { text: "Nice to meet you, Ana." } } }, { blob: { kind: "state", step: 2 } }],
  }));
  const retry = await data.send(new CreateEventCommand({
    memoryId, actorId: "user-1", sessionId: SESSION, eventTimestamp: new Date(t0.getTime() + 2000), clientToken: "client-token-0001",
    payload: [{ conversational: { role: "USER", content: { text: "Thanks" } } }],
  }));
  const again = await data.send(new CreateEventCommand({
    memoryId, actorId: "user-1", sessionId: SESSION, eventTimestamp: new Date(t0.getTime() + 2000), clientToken: "client-token-0001",
    payload: [{ conversational: { role: "USER", content: { text: "Thanks" } } }],
  }));
  assert.equal(again.event!.eventId, retry.event!.eventId, "clientToken makes CreateEvent idempotent");

  const events = await data.send(new ListEventsCommand({ memoryId, actorId: "user-1", sessionId: SESSION, includePayloads: true }));
  assert.deepEqual(events.events!.map((e) => e.eventId), [retry.event!.eventId, e2.event!.eventId, e1.event!.eventId], "newest first");
  assert.equal(events.events![2]!.payload![0]!.conversational!.content!.text, "My name is Ana and I live in Lisbon.");
  assert.deepEqual(events.events![1]!.payload![1]!.blob, { kind: "state", step: 2 });
  assert.equal(events.events![2]!.eventTimestamp!.getTime(), t0.getTime());
  const paged = await data.send(new ListEventsCommand({ memoryId, actorId: "user-1", sessionId: SESSION, maxResults: 2 }));
  assert.equal(paged.events!.length, 2);
  assert.ok(paged.nextToken);
  const page2 = await data.send(new ListEventsCommand({ memoryId, actorId: "user-1", sessionId: SESSION, maxResults: 2, nextToken: paged.nextToken }));
  assert.deepEqual(page2.events!.map((e) => e.eventId), [e1.event!.eventId]);
  const filtered = await data.send(new ListEventsCommand({
    memoryId, actorId: "user-1", sessionId: SESSION,
    filter: { eventMetadata: [{ left: { metadataKey: "channel" }, operator: "EQUALS_TO", right: { metadataValue: { stringValue: "web" } } }] },
  }));
  assert.deepEqual(filtered.events!.map((e) => e.eventId), [e1.event!.eventId]);
  const one = await data.send(new GetEventCommand({ memoryId, actorId: "user-1", sessionId: SESSION, eventId: e2.event!.eventId! }));
  assert.equal(one.event!.payload![0]!.conversational!.role, "ASSISTANT");
  const actors = await data.send(new ListActorsCommand({ memoryId }));
  assert.deepEqual(actors.actorSummaries!.map((x) => x.actorId), ["user-1"]);
  const sessions = await data.send(new ListSessionsCommand({ memoryId, actorId: "user-1" }));
  assert.deepEqual(sessions.sessionSummaries!.map((x) => x.sessionId), [SESSION]);
  await data.send(new DeleteEventCommand({ memoryId, actorId: "user-1", sessionId: SESSION, eventId: retry.event!.eventId! }));
  await rejects(data.send(new GetEventCommand({ memoryId, actorId: "user-1", sessionId: SESSION, eventId: retry.event!.eventId! })), "ResourceNotFoundException", 404);

  // Long-term memory: records
  const batch = await data.send(new BatchCreateMemoryRecordsCommand({
    memoryId,
    records: [
      { requestIdentifier: "r1", namespaces: ["/users/user-1/facts"], content: { text: "Ana lives in Lisbon." }, timestamp: t0, memoryStrategyId: "facts" },
      { requestIdentifier: "r2", namespaces: ["/users/user-1/facts"], content: { text: "Ana prefers tea over coffee." }, timestamp: t0 },
      { requestIdentifier: "r3", namespaces: ["/users/user-2/facts"], content: { text: "Bruno lives in Lisbon too." }, timestamp: t0 },
    ],
  }));
  assert.equal(batch.successfulRecords!.length, 3);
  assert.deepEqual(batch.failedRecords, []);
  const hits = await data.send(new RetrieveMemoryRecordsCommand({ memoryId, namespace: "/users/user-1/facts", searchCriteria: { searchQuery: "where does Ana live?", topK: 5 } }));
  assert.equal(hits.memoryRecordSummaries![0]!.content!.text, "Ana lives in Lisbon.");
  assert.equal(hits.memoryRecordSummaries![0]!.score, 1);
  assert.ok(hits.memoryRecordSummaries!.every((r) => r.namespaces![0] === "/users/user-1/facts"), "namespace scoping");
  const all = await data.send(new ListMemoryRecordsCommand({ memoryId, namespacePath: "/users" }));
  assert.equal(all.memoryRecordSummaries!.length, 3);
  const del = await data.send(new BatchDeleteMemoryRecordsCommand({ memoryId, records: [{ memoryRecordId: all.memoryRecordSummaries![0]!.memoryRecordId! }] }));
  assert.equal(del.successfulRecords!.length, 1);

  // AWS-style errors through the SDK
  await rejects(control.send(new GetMemoryCommand({ memoryId: "missing_mem-0123456789" })), "ResourceNotFoundException", 404);
  await rejects(data.send(new CreateEventCommand({ memoryId, actorId: "user-1", sessionId: SESSION, eventTimestamp: t0, payload: [] })), "ValidationException", 400);
  const notImpl = await rejects(data.send(new InvokeAgentRuntimeCommand({
    agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/x-0123456789", runtimeSessionId: "s".repeat(40), payload: new TextEncoder().encode("{}"),
  })), "NotImplementedException", 501);
  assert.match((notImpl as Error).message, /InvokeAgentRuntime/);
  const bad = clients(h, { accessKeyId: key.accessKeyId, secretAccessKey: "wrong-secret-wrong-secret-wrong" });
  await rejects(bad.data.send(new ListActorsCommand({ memoryId })), "InvalidSignatureException", 403);
  const awsKey = clients(h, { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" });
  await rejects(awsKey.data.send(new ListActorsCommand({ memoryId })), "UnrecognizedClientException", 403);

  // The bearer path for raw HTTP clients.
  const raw = await h.fetch(`/agentcore/memories/${memoryId}/actors`, { method: "POST", bearer: a.apiKey, body: "{}" });
  assert.equal(raw.status, 200);
  assert.deepEqual(((await raw.json()) as { actorSummaries: unknown[] }).actorSummaries, [{ actorId: "user-1" }]);
  const noAuth = await h.fetch(`/agentcore/memories/${memoryId}/actors`, { method: "POST", body: "{}" });
  assert.equal(noAuth.status, 403);
  assert.equal(noAuth.headers.get("x-amzn-errortype"), "AccessDeniedException");
  assert.equal(((await noAuth.json()) as { __type: string }).__type, "AccessDeniedException");

  // Scopes: a read-only key cannot write.
  const ro = clients(h, await mintKey(h, a.apiKey, ["agentcore:read"]));
  await ro.data.send(new ListActorsCommand({ memoryId }));
  await rejects(ro.data.send(new CreateEventCommand({ memoryId, actorId: "user-1", sessionId: SESSION, eventTimestamp: t0, payload: [{ conversational: { role: "USER", content: { text: "x" } } }] })), "AccessDeniedException", 403);

  // Listing never returns secrets; revoking stops SigV4 at once.
  const keys = await h.fetch("/v2/agentcore/access-keys", { bearer: a.apiKey });
  const keysText = await keys.text();
  assert.ok(!keysText.includes(key.secretAccessKey));
  assert.ok(!keysText.includes("sealed"));
  const revoke = await h.fetch(`/v2/agentcore/access-keys/${key.accessKeyId}`, { method: "DELETE", bearer: a.apiKey });
  assert.equal(revoke.status, 200);
  await rejects(data.send(new ListActorsCommand({ memoryId })), "UnrecognizedClientException", 403);
});

test("AgentCore facade isolates tenants: memories, events, access keys", async () => {
  const h = await harness();
  const a = await h.createTenant("agentcore-iso-a");
  const b = await h.createTenant("agentcore-iso-b");
  const ka = await mintKey(h, a.apiKey);
  const kb = await mintKey(h, b.apiKey);
  const A = clients(h, ka);
  const B = clients(h, kb);
  const mem = await A.control.send(new CreateMemoryCommand({ name: "private_mem", eventExpiryDuration: 7 }));
  const memoryId = mem.memory!.id!;
  await A.data.send(new CreateEventCommand({ memoryId, actorId: "alice", sessionId: "s1", eventTimestamp: new Date(), payload: [{ conversational: { role: "USER", content: { text: "tenant A secret note" } } }] }));

  assert.deepEqual((await B.control.send(new ListMemoriesCommand({}))).memories, []);
  await rejects(B.control.send(new GetMemoryCommand({ memoryId })), "ResourceNotFoundException", 404);
  await rejects(B.data.send(new ListEventsCommand({ memoryId, actorId: "alice", sessionId: "s1" })), "ResourceNotFoundException", 404);
  await rejects(B.data.send(new CreateEventCommand({ memoryId, actorId: "alice", sessionId: "s1", eventTimestamp: new Date(), payload: [{ conversational: { role: "USER", content: { text: "inject" } } }] })), "ResourceNotFoundException", 404);
  // Same name in B is a different memory.
  const memB = await B.control.send(new CreateMemoryCommand({ name: "private_mem", eventExpiryDuration: 7 }));
  assert.notEqual(memB.memory!.id, memoryId);
  // A's access key id with B's secret, and B's bearer on A's memory, both fail.
  const forged = clients(h, { accessKeyId: ka.accessKeyId, secretAccessKey: kb.secretAccessKey });
  await rejects(forged.data.send(new ListActorsCommand({ memoryId })), "InvalidSignatureException", 403);
  const raw = await h.fetch(`/agentcore/memories/${memoryId}/actor/alice/sessions/s1`, { method: "POST", bearer: b.apiKey, body: "{}" });
  assert.equal(raw.status, 404);
  assert.ok(!(await raw.text()).includes("secret note"));
  // B cannot revoke A's key.
  const del = await h.fetch(`/v2/agentcore/access-keys/${ka.accessKeyId}`, { method: "DELETE", bearer: b.apiKey });
  assert.equal(del.status, 404);
  await A.data.send(new ListActorsCommand({ memoryId }));
  // An agent token is not a tenant credential for the facade.
  const agent = await h.fetch("/v2/agents/iso-agent", { method: "PUT", bearer: a.apiKey, body: JSON.stringify({ model: "mock/default" }) });
  const agentToken = ((await agent.json()) as { agentToken: string }).agentToken;
  const viaAgent = await h.fetch(`/agentcore/memories/${memoryId}/actors`, { method: "POST", bearer: agentToken, body: "{}" });
  assert.equal(viaAgent.status, 403);
});

test("POST /v2/import/agentcore translates a fake AWS account, reports what cannot move, and never leaks credentials", async () => {
  const h = await harness();
  const a = await h.createTenant("agentcore-import-a");
  const b = await h.createTenant("agentcore-import-b");
  const importBody = {
    region: "us-east-1",
    credentials: LONG_TERM,
    assumeRole: { roleArn: "arn:aws:iam::123456789012:role/camelrun-import" },
    modelMap: { "us.anthropic.claude-sonnet-4-5-v1:0": "mock/default", "us.anthropic.claude-haiku-4-5-v1:0": "mock/echo" },
    sessionDefinition: "agentcore-support-agent",
  };

  // Long-term keys without assumeRole are refused before any AWS call.
  seen.length = 0;
  const refused = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ region: "us-east-1", credentials: LONG_TERM }) });
  assert.equal(refused.status, 400);
  assert.equal(seen.length, 0);
  // A region that would steer requests off *.amazonaws.com is refused.
  for (const region of ["evil.example.com", "us-east-1.evil.com/x", "us-east-1@evil"]) {
    const r = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ ...importBody, region }) });
    assert.equal(r.status, 400);
  }
  assert.equal(seen.length, 0);
  // Agent tokens and missing auth cannot import.
  assert.equal((await h.fetch("/v2/import/agentcore", { method: "POST", body: JSON.stringify(importBody) })).status, 401);

  // Dry run: reads, writes nothing.
  const dry = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ ...importBody, dryRun: true }) });
  assert.equal(dry.status, 200);
  const dryText = await dry.text();
  const dryReport = JSON.parse(dryText) as { created: { definitions: unknown[] } };
  assert.equal(dryReport.created.definitions.length, 2, dryText + "\n" + JSON.stringify(seen.slice(0, 5)) + fakeErrors.join("\n"));
  assert.equal(((await (await h.fetch("/v2/definitions", { bearer: a.apiKey })).json()) as { definitions: unknown[] }).definitions.length, 0);

  seen.length = 0;
  const res = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify(importBody) });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const report = JSON.parse(text) as {
    source: { accountId: string; credentialKind: string };
    created: {
      definitions: Array<{ slug: string; model?: string; mcpServers: string[]; instructionsFrom: string }>;
      memories: Array<{ memoryId: string; events: number; records: number }>;
      sessions: Array<{ key: string; agentId?: string; messages: number; alreadyImported?: boolean }>;
      skills: Array<{ slug: string; records: number }>;
      mcpServers: Array<{ name: string; url: string; attachedTo: string[] }>;
    };
    cannotMove: Array<{ resource: string; what: string }>;
    manualSteps: string[];
    errors: Array<{ step: string; type: string; message: string }>;
  };

  // Outbound: only https://*.amazonaws.com, every request SigV4-signed correctly, and after AssumeRole only the
  // 15-minute session credentials are used.
  assert.ok(seen.length > 10);
  for (const s of seen) {
    const u = new URL(s.url);
    assert.equal(u.protocol, "https:");
    assert.match(u.hostname, /^[a-z0-9-]+\.us-east-1\.amazonaws\.com$/);
    assert.ok(s.signatureOk, `bad signature on ${s.url}`);
  }
  assert.equal(seen[0]!.url, "https://sts.us-east-1.amazonaws.com/");
  assert.equal(seen[0]!.accessKeyId, LONG_TERM.accessKeyId);
  for (const s of seen.slice(1)) {
    assert.equal(s.accessKeyId, STS_SESSION.accessKeyId);
    assert.equal(s.securityToken, STS_SESSION.sessionToken);
  }
  assert.equal(report.source.accountId, "123456789012");
  assert.equal(report.source.credentialKind, "assumed-role");

  // Translation
  const support = report.created.definitions.find((d) => d.slug === "agentcore-support-agent")!;
  assert.equal(support.model, "mock/default");
  assert.equal(support.instructionsFrom, "environment");
  assert.deepEqual(support.mcpServers, ["tools-orders"]);
  const triage = report.created.definitions.find((d) => d.slug === "agentcore-harness-triage")!;
  assert.equal(triage.model, "mock/echo");
  assert.deepEqual(triage.mcpServers.sort(), ["kb", "tools-orders"]);
  const defs = (await (await h.fetch("/v2/definitions", { bearer: a.apiKey })).json()) as { definitions: Array<{ slug: string; config: Record<string, unknown> }> };
  const supportCfg = defs.definitions.find((d) => d.slug === "agentcore-support-agent")!.config;
  assert.equal(supportCfg.instructions, "You are Acme support. Be brief.");
  assert.deepEqual(supportCfg.mcpServers, [{ name: "tools-orders", url: "https://mcp.orders.example.com/mcp" }]);
  const triageCfg = defs.definitions.find((d) => d.slug === "agentcore-harness-triage")!.config;
  assert.equal(triageCfg.instructions, "Triage incoming tickets.\n\nAnswer with a label.");
  assert.deepEqual(triageCfg.builtins, ["browser"]);
  const triageServers = triageCfg.mcpServers as Array<{ headers?: Record<string, string> }>;
  assert.ok(triageServers.every(server => !Object.keys(server.headers ?? {}).length), "MCP headers are not copied by default");
  assert.deepEqual(report.created.mcpServers.map((m) => m.url), ["https://mcp.orders.example.com/mcp"]);

  const what = report.cannotMove.map((c) => `${c.resource}: ${c.what}`);
  assert.ok(what.some((w) => w.includes("runtime/support_agent") && w.includes("container image")));
  assert.ok(what.some((w) => w.includes("target/billing") && w.includes("Lambda")));
  assert.ok(what.some((w) => w.includes("harness/triage") && w.includes("inline function tool escalate")));
  assert.ok(what.some((w) => w.startsWith("identity")));
  assert.ok(report.manualSteps.some((m) => m.includes("STRIPE_KEY")), "env var names are reported");
  assert.ok(report.manualSteps.some((m) => m.includes("JWT authorizer")));
  // The target whose error echoed credentials is an error entry, scrubbed.
  const t3 = report.errors.find((e) => e.step.startsWith("gateway"))!;
  assert.equal(t3.type, "AccessDeniedException");
  assert.match(t3.message, /\[REDACTED\]/);

  // Memory → facade (same ids), session agent with history, records skill.
  assert.deepEqual(report.created.memories.map((m) => [m.memoryId, m.events, m.records]), [["support_mem-AbCdEf1234", 4, 2]]);
  const ev = await h.fetch("/agentcore/memories/support_mem-AbCdEf1234/actor/user-1/sessions/sess-1", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ includePayloads: true }) });
  const evBody = (await ev.json()) as { events: Array<{ eventId: string; metadata?: unknown }> };
  assert.deepEqual(evBody.events.map((e) => e.eventId), ["1764000004000#aa04", "1764000003000#aa03", "1764000002000#aa02", "1764000001000#aa01"]);
  assert.deepEqual(evBody.events[3]!.metadata, { channel: { stringValue: "web" } });
  const session = report.created.sessions[0]!;
  assert.match(session.key, /^agentcore\.support_mem\.[0-9a-f]{32}$/, "derived from the full memory ARN, actor and session");
  assert.ok(session.agentId);
  const hist = (await (await h.fetch(`/v2/agents/${session.agentId}/history?after=0&limit=50`, { bearer: a.apiKey })).json()) as { messages: Array<{ role: string; content: { text?: string; toolCalls?: Array<{ name: string }>; toolCallId?: string } }> };
  assert.deepEqual(hist.messages.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
  assert.equal(hist.messages[0]!.content.text, "Where is order 42?");
  assert.equal(hist.messages[1]!.content.toolCalls![0]!.name, "lookup_order");
  assert.equal(hist.messages[2]!.content.toolCallId, "tu1");
  assert.equal(hist.messages[3]!.content.text, "Your order 42 ships tomorrow.");
  // The session agent runs on the imported definition and continues the conversation. Its gateway MCP servers
  // (example.com hosts here) cannot be reached: they are deferred, so the run goes on with a run_warning naming them.
  const run = await h.fetch(`/v2/agents/${session.agentId}/runs`, { method: "POST", bearer: a.apiKey, body: JSON.stringify({ prompt: "Thanks!", wait: true }) });
  assert.equal(((await run.json()) as { status: string }).status, "completed");
  assert.match(report.created.skills[0]!.slug, /^agentcore\/memory-support-mem-[0-9a-f]{16}$/, "the slug carries a digest of the source memory ARN");
  const skill = (await (await h.fetch(`/v2/skills/${report.created.skills[0]!.slug}`, { bearer: a.apiKey })).json()) as { files: Record<string, string> };
  assert.ok(Object.values(skill.files).join("\n").includes("User lives in Lisbon and ships to Porto."));
  const retrieved = await h.fetch("/agentcore/memories/support_mem-AbCdEf1234/retrieve", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ namespace: "/users/user-1/facts", searchCriteria: { searchQuery: "how to contact by email" } }) });
  assert.equal(((await retrieved.json()) as { memoryRecordSummaries: Array<{ content: { text: string } }> }).memoryRecordSummaries[0]!.content.text, "User prefers email over phone.");

  // Re-running is idempotent.
  const again = (await (await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify(importBody) })).json()) as typeof report;
  assert.equal(again.created.sessions[0]!.alreadyImported, true);
  assert.equal(again.created.sessions[0]!.agentId, session.agentId);
  const ev2 = (await (await h.fetch("/agentcore/memories/support_mem-AbCdEf1234/actor/user-1/sessions/sess-1", { method: "POST", bearer: a.apiKey, body: "{}" })).json()) as { events: unknown[] };
  assert.equal(ev2.events.length, 4);

  // An STS session passed directly is used as is.
  seen.length = 0;
  const direct = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ region: "us-east-1", credentials: DIRECT_SESSION, include: { runtimes: false, harnesses: false, gateways: false }, dryRun: true }) });
  assert.equal(direct.status, 200);
  assert.ok(seen.length > 0 && seen.every((s) => s.accessKeyId === DIRECT_SESSION.accessKeyId && s.securityToken === DIRECT_SESSION.sessionToken));

  // Tenant B sees none of it.
  assert.equal(((await (await h.fetch("/v2/definitions", { bearer: b.apiKey })).json()) as { definitions: unknown[] }).definitions.length, 0);
  const bMem = await h.fetch("/agentcore/control/memories/", { method: "POST", bearer: b.apiKey, body: "{}" });
  assert.deepEqual(((await bMem.json()) as { memories: unknown[] }).memories, []);
  assert.equal((await h.fetch(`/v2/agents/${session.agentId}/history`, { bearer: b.apiKey })).status, 404);

  // Credential hygiene: nothing secret in any response, in Durable Object storage on disk, or in the logs.
  const everything = [text, JSON.stringify(again), JSON.stringify(defs), JSON.stringify(skill)].join("\n");
  for (const s of ALL_SECRETS) assert.ok(!everything.includes(s), `response leaked ${s.slice(0, 6)}...`);
  const stored = walkFiles(h.persistDir).map(readIfPresent).join("\n");
  assert.ok(stored.includes("Where is order 42?") && stored.includes("You are Acme support"), "the scan reads the real Durable Object files");
  for (const s of [...ALL_SECRETS, LONG_TERM.accessKeyId, STS_SESSION.accessKeyId, DIRECT_SESSION.accessKeyId]) {
    assert.ok(!stored.includes(s), `storage holds ${s.slice(0, 6)}...`);
  }
  const logText = h.logs.join("");
  for (const s of [...ALL_SECRETS, LONG_TERM.accessKeyId, STS_SESSION.accessKeyId, DIRECT_SESSION.accessKeyId]) {
    assert.ok(!logText.includes(s), `logs hold ${s.slice(0, 6)}...`);
  }
});

type Report = {
  created: { sessions: Array<{ key: string; agentId?: string; messages: number; alreadyImported?: boolean }>; memories: Array<{ memoryId: string; events: number }> };
  errors: Array<{ step: string; type: string; message: string }>;
  truncated: string[];
};

test("importer limits: streamed oversized bodies and responses are cut off, redirects are not followed, repeated cursors and page limits stop loops", async () => {
  const h = await harness();
  const a = await h.createTenant("agentcore-import-limits");
  // A chunked import body over 64 KiB (no Content-Length) is refused while streaming.
  const big = await h.fetch("/v2/import/agentcore", {
    method: "POST", bearer: a.apiKey, duplex: "half",
    body: new ReadableStream({ start(c) { for (let i = 0; i < 9; i++) c.enqueue(new TextEncoder().encode(" ".repeat(8 * 1024))); c.close(); } }),
  } as RequestInit);
  assert.equal(big.status, 413);

  // An oversized STS response is not read past 64 KiB.
  seen.length = 0;
  const sts = (await (await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ region: "ca-central-1", credentials: LONG_TERM, assumeRole: { roleArn: "arn:aws:iam::123456789012:role/x" } }) })).json()) as Report;
  assert.deepEqual(sts.errors.map((e) => [e.step, e.type]), [["sts:AssumeRole", "ResponseTooLarge"]]);
  assert.equal(seen.length, 1);

  // The hostile source: a redirect off AWS, a 17 MiB streamed response, cursors that repeat or never end.
  seen.length = 0;
  const res = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: a.apiKey, body: JSON.stringify({ region: "ap-south-1", credentials: DIRECT_SESSION, sessions: false, limits: { pages: 3 } }) });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const report = JSON.parse(text) as Report;
  const errs = Object.fromEntries(report.errors.map((e) => [e.step, e.type]));
  assert.equal(errs.ListGateways, "UnexpectedRedirect", text);
  // 17 MiB is over the 8 MiB a listing may read in all: cut off while streaming and reported.
  assert.ok(report.truncated.includes("ListAgentRuntimes: stopped after 8388608 bytes"), text);
  assert.equal(errs.ListAgentRuntimes, undefined);
  assert.ok(seen.every((s) => new URL(s.url).hostname.endsWith(".ap-south-1.amazonaws.com")), "the redirect target was never fetched");
  assert.ok(report.truncated.some((t) => t.startsWith("ListActors loop_mem") && t.includes("repeated a nextToken")), text);
  assert.ok(report.truncated.some((t) => t.startsWith("memory/loop_mem/user-1/sess-1") && t.includes("repeated a nextToken")), text);
  assert.ok(report.truncated.some((t) => t.startsWith("ListMemoryRecords loop_mem") && t.includes("stopped after 3 pages")), text);
  const eventPages = seen.filter((s) => s.url.endsWith("/sessions/sess-1")).length;
  assert.equal(eventPages, 2, "the second page repeated the cursor; no third call");
  assert.equal(seen.filter((s) => s.url.endsWith("/memoryRecords")).length, 3, "limits.pages bounds the record listing");
  assert.deepEqual(report.created.memories.map((m) => [m.memoryId, m.events]), [["loop_mem-LoopLoop01", 2]]);
});

test("importer: two AWS sources with the same memory name, actor and session import into different agents; the same memory id from another account is refused", async () => {
  const h = await harness();
  const c = await h.createTenant("agentcore-import-collide");
  const def = await h.fetch("/v2/definitions/collide-def", { method: "PUT", bearer: c.apiKey, body: JSON.stringify({ model: "mock/default", instructions: "Continue the conversation." }) });
  assert.ok(def.ok, await def.text());
  const body = (region: string) => JSON.stringify({ region, credentials: DIRECT_SESSION, include: { runtimes: false, harnesses: false, gateways: false }, sessionDefinition: "collide-def" });
  const run = async (region: string) => {
    const r = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: c.apiKey, body: body(region) });
    const t = await r.text();
    assert.equal(r.status, 200, t);
    return JSON.parse(t) as Report;
  };
  const east = await run("us-east-1");
  const west = await run("us-west-2");
  const e = east.created.sessions[0]!;
  const w = west.created.sessions[0]!;
  assert.ok(e.agentId && w.agentId);
  assert.notEqual(e.key, w.key, "the key includes the source memory ARN (account, region, memory id)");
  assert.notEqual(e.agentId, w.agentId);
  assert.equal(w.alreadyImported, false, "the west session was not mistaken for the east one");
  const history = async (agentId: string) => ((await (await h.fetch(`/v2/agents/${agentId}/history?after=0&limit=50`, { bearer: c.apiKey })).json()) as { messages: Array<{ content: { text?: string } }> }).messages.map((m) => m.content.text);
  assert.equal((await history(e.agentId!))[0], "Where is order 42?");
  assert.deepEqual(await history(w.agentId!), ["West coast question?", "West answer."]);
  // Same memory name, different sources: two skills, neither replacing the other.
  const eSkill = (east as Report & { created: { skills: Array<{ slug: string }> } }).created.skills[0]!.slug;
  const wSkill = (west as Report & { created: { skills: Array<{ slug: string }> } }).created.skills[0]!.slug;
  assert.notEqual(eSkill, wSkill);
  const files = async (slug: string) => Object.values(((await (await h.fetch(`/v2/skills/${slug}`, { bearer: c.apiKey })).json()) as { files: Record<string, string> }).files).join("\n");
  assert.ok((await files(eSkill)).includes("User lives in Lisbon") && !(await files(eSkill)).includes("West user"));
  assert.ok((await files(wSkill)).includes("West user prefers SMS") && !(await files(wSkill)).includes("Lisbon"));
  // Re-importing the same source stays idempotent.
  const westAgain = await run("us-west-2");
  assert.equal(westAgain.created.sessions[0]!.key, w.key);
  assert.equal(westAgain.created.sessions[0]!.agentId, w.agentId);
  assert.equal(westAgain.created.sessions[0]!.alreadyImported, true);
  assert.equal((westAgain as Report & { created: { skills: Array<{ slug: string }> } }).created.skills[0]!.slug, wSkill, "re-importing a source writes the same skill");
  // eu-west-1 serves a memory with east's id from another account: refused, nothing merged.
  const eu = await run("eu-west-1");
  assert.deepEqual(eu.errors.map((x) => [x.step, x.type]), [["memory support_mem-AbCdEf1234", "SourceCollision"]]);
  assert.equal(eu.created.sessions.length, 0);
  const ev = (await (await h.fetch("/agentcore/memories/support_mem-AbCdEf1234/actor/user-1/sessions/sess-1", { method: "POST", bearer: c.apiKey, body: "{}" })).json()) as { events: unknown[] };
  assert.equal(ev.events.length, 4, "east's events are untouched");
});

test("importer: two concurrent imports of one memory id from different sources never mix; exactly one wins", async () => {
  const h = await harness();
  const c = await h.createTenant("agentcore-import-race");
  const body = (region: string) => JSON.stringify({ region, credentials: DIRECT_SESSION, include: { runtimes: false, harnesses: false, gateways: false }, sessions: false });
  const [east, eu] = (await Promise.all(["us-east-1", "eu-west-1"].map(async (region) => {
    const r = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: c.apiKey, body: body(region) });
    const t = await r.text();
    assert.equal(r.status, 200, t);
    return JSON.parse(t) as Report;
  }))) as [Report, Report];
  const lost = [east, eu].filter((r) => r.errors.some((e) => e.type === "SourceCollision"));
  assert.equal(lost.length, 1, JSON.stringify([east.errors, eu.errors]));
  const eastWon = lost[0] === eu;
  const ev = (await (await h.fetch("/agentcore/memories/support_mem-AbCdEf1234/actor/user-1/sessions/sess-1", { method: "POST", bearer: c.apiKey, body: "{}" })).json()) as { events: Array<{ eventId: string }> };
  const ids = ev.events.map((e) => e.eventId);
  if (eastWon) assert.ok(ids.length === 4 && ids.every((i) => i.includes("#aa")), ids.join(","));
  else assert.ok(ids.length === 2 && ids.every((i) => i.includes("#bb")), ids.join(","));
  const mem = (await (await h.fetch("/agentcore/control/memories/support_mem-AbCdEf1234/details", { bearer: c.apiKey })).json()) as { memory: { arn: string } };
  assert.match(mem.memory.arn, eastWon ? /:123456789012:/ : /:210987654321:/, "the memory keeps the winner's source");
});

test("importer: record pages are consumed under the byte and record budgets, not buffered first", async () => {
  const h = await harness();
  const c = await h.createTenant("agentcore-import-budget");
  const run = async (limits: Record<string, number>) => {
    seen.length = 0;
    const r = await h.fetch("/v2/import/agentcore", { method: "POST", bearer: c.apiKey, body: JSON.stringify({ region: "sa-east-1", credentials: DIRECT_SESSION, include: { runtimes: false, harnesses: false, gateways: false }, sessions: false, dryRun: true, limits }) });
    const t = await r.text();
    assert.equal(r.status, 200, t);
    return { report: JSON.parse(t) as Report & { created: { memories: Array<{ records: number }> } }, pages: seen.filter((x) => x.url.endsWith("/memoryRecords")).length };
  };
  // 500 pages allowed, about 1.6 MB each: the 24 MiB budget stops it after 15 pages; the 16th is cut off unread.
  const big = await run({ pages: 500 });
  assert.equal(big.pages, 16, JSON.stringify(big.report.truncated));
  assert.ok(big.report.truncated.includes(`memory/budget_mem: records stopped after ${24 * 1024 * 1024} bytes`), JSON.stringify(big.report.truncated));
  assert.equal(big.report.created.memories[0]!.records, 1500);
  // A small record limit stops after the first page.
  const few = await run({ pages: 500, records: 5 });
  assert.equal(few.pages, 1);
  assert.equal(few.report.created.memories[0]!.records, 5);
  assert.ok(few.report.truncated.includes("memory/budget_mem: records capped at 5"));
});
