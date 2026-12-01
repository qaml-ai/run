# AWS Bedrock AgentCore compatibility

What AgentCore is (checked 2026-12-01), what camelRun v2 offers for it, and why. User guide:
[migrate from Bedrock AgentCore](../../../docs/guides/migrate-from-bedrock-agentcore.md). Code:
`v2/worker/src/compat/agentcore/`. Tests: `v2/tests/agentcore-compat.test.ts`.

**In short.** camelRun does not emulate AgentCore Runtime: Runtime hosts your own container, camelRun runs camelRun
agents. camelRun offers three things:

1. **An importer**, `POST /v2/import/agentcore`. It reads an AgentCore account with short-lived AWS credentials and
   recreates what can move: definitions, MCP servers, memory, and sessions with their history.
2. **The AgentCore Memory API**, served at `/agentcore` and `/agentcore/control`. The unmodified AWS SDKs call it
   after an endpoint override, signing with camelRun-issued SigV4 keys.
3. **A report of what cannot move.**

Sources are marked **[DP]** for the data-plane service model and **[CP]** for the control-plane model:

- [DP] https://github.com/boto/botocore/blob/develop/botocore/data/bedrock-agentcore/2024-02-28/service-2.json
- [CP] https://github.com/boto/botocore/blob/develop/botocore/data/bedrock-agentcore-control/2023-06-05/service-2.json

`operations.ts` lists every operation from both models (82 data-plane, 175 control-plane), so an unsupported call is
rejected by name.

## 1. Research

### Services

| | Data plane | Control plane |
|---|---|---|
| botocore name / serviceId | `bedrock-agentcore` / "Bedrock AgentCore" | `bedrock-agentcore-control` / "Bedrock AgentCore Control" |
| API version | 2024-02-28 | 2023-06-05 |
| Protocol, auth | rest-json, SigV4 | rest-json, SigV4 |
| SigV4 signing name | `bedrock-agentcore` | `bedrock-agentcore` (same) |
| Default host | `bedrock-agentcore.<region>.amazonaws.com` | `bedrock-agentcore-control.<region>.amazonaws.com` |

The endpoint rule sets take an `Endpoint` parameter, which is how `endpoint_url` overrides work.
Data-plane rule set: https://github.com/boto/botocore/blob/develop/botocore/data/bedrock-agentcore/2024-02-28/endpoint-rule-set-1.json

### Components

The overview lists Harness, Runtime, Memory, Gateway, Identity, Code Interpreter, Browser, Observability, Payments,
Evaluations, Optimization, Policy and Registry
(https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/what-is-bedrock-agentcore.html).

- **Runtime** hosts your agent, as a container image or a code package (Python 3.10 to 3.14, Node 22) [CP].
  - **Calls.** `InvokeAgentRuntime` is `POST /runtimes/{agentRuntimeArn}/invocations?qualifier=`. The payload is an
    opaque blob of up to 100 MB. The session travels in `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` (33 to 256
    characters) and the end user in `X-Amzn-Bedrock-AgentCore-Runtime-User-Id`. The response is a stream, JSON or
    SSE [DP].
  - **Other calls:** `StopRuntimeSession`, `InvokeAgentRuntimeCommand` (a shell command inside the session) and
    `GetAgentCard` [DP].
  - **Container contract:** `POST /invocations` and `GET /ping` on port 8080, ARM64 by default
    (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-http-protocol-contract.html). MCP
    servers use 8000 and `/mcp`; A2A uses 9000
    (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-service-contract.html).
  - **Sessions.** Each session gets its own microVM. It stops after 15 minutes idle (default) or 8 hours (maximum),
    and its state is lost unless session storage is configured. There is no API for session history
    (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html).
- **Harness** (new) is a managed agent loop: model, system prompt, tools and skills.
  - Configuration: `CreateHarness` / `GetHarness` [CP]. The model is a Bedrock, OpenAI, Gemini or LiteLLM config.
    Tool types are `remote_mcp`, `agentcore_gateway`, `agentcore_browser`, `agentcore_code_interpreter` and
    `inline_function`.
  - Invoking: `InvokeHarness` (`POST /harnesses/invoke`) returns an AWS event stream (binary
    `vnd.amazon.eventstream`) [DP].
  - Of all AgentCore resources, a harness is the closest to a camelRun definition.
- **Memory.**
  - **Short-term events:** `CreateEvent`, `ListEvents`, `GetEvent`, `DeleteEvent`, `ListActors`, `ListSessions`.
    Each event carries payload items (`conversational` {role USER/ASSISTANT/TOOL/OTHER, text up to 100,000
    characters}, `blob`, `json`), up to 15 metadata entries, and an optional branch [DP].
  - **Long-term records:** `BatchCreate`/`BatchUpdate`/`BatchDelete`, `ListMemoryRecords`, `RetrieveMemoryRecords`,
    `GetMemoryRecord`, `DeleteMemoryRecord`. A record's text is at most 16,000 characters and it sits in one
    namespace [DP].
  - **Strategies:** SEMANTIC, SUMMARIZATION, USER_PREFERENCE, CUSTOM, EPISODIC, plus self-managed [CP].
  - **Default namespaces:**
    - semantic: `/strategy/{memoryStrategyId}/actors/{actorId}/`
      (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/semantic-memory-strategy.html)
    - summary: `/strategy/{memoryStrategyId}/actor/{actorId}/session/{sessionId}/`
      (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/summary-strategy.html)
    - user-preference and episodic: **unconfirmed**. camelRun assumes they match the semantic default.
  - **Ordering.** `ListEvents` returns the newest event first. The Python SDK's docstring says "chronological", but
    its Strands converter iterates `reversed(events)`
    (https://github.com/aws/bedrock-agentcore-sdk-python/blob/main/src/bedrock_agentcore/memory/integrations/strands/bedrock_converter.py).
    The Strands session manager stores each message as a JSON `SessionMessage` in the conversational text (same file).
- **Gateway** turns APIs into one MCP endpoint (`gatewayUrl`).
  - Target types: `mcp.{openApiSchema, smithyModel, lambda, mcpServer, apiGateway, connector}`, `http.*` and
    `inference.*` [CP].
  - Outbound credentials: `GATEWAY_IAM_ROLE`, `OAUTH`, `API_KEY`, `CALLER_IAM_CREDENTIALS`, `JWT_PASSTHROUGH` [CP].
  - Docs: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-supported-targets.html
- **Identity.** Workload identities, OAuth2 and API-key credential providers, and a token vault.
  - Calls: `GetWorkloadAccessToken*`, `GetResourceOauth2Token`, `GetResourceApiKey` [DP].
  - Runtime exchanges the inbound JWT for a workload token
    (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html).
- **Code Interpreter and Browser:** start, invoke and stop sessions under `/code-interpreters/...` and `/browsers/...`
  [DP].
- **Observability:** OTEL telemetry stored in CloudWatch
  (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/observability.html).
- **Newer pieces in the models:**
  - Policy (Cedar-compatible rules for Gateway)
  - Evaluations and Optimization (A/B tests, recommendations)
  - Registry
  - Payments (x402)
  - Web Search (`InvokeWebSearch`)
  - Agent insights

  **Unconfirmed:** which of these launched at re:Invent 2025 and which during 2026.

### Inbound auth

A runtime takes either SigV4 (IAM, the default) or a JWT bearer token, never both
(https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html).

- **JWT authorizer.** `customJWTAuthorizer` checks `discoveryUrl`, `allowedAudience`, `allowedClients`, scopes and
  custom claims [CP].
- **Bearer callers** use raw HTTPS, because the SDKs only sign with SigV4. The request is
  `POST https://bedrock-agentcore.<region>.amazonaws.com/runtimes/<url-encoded ARN>/invocations?qualifier=DEFAULT`
  with `Authorization: Bearer`.
- **End-user header.** `X-Amzn-Bedrock-AgentCore-Runtime-User-Id` requires the extra IAM action
  `InvokeAgentRuntimeForUser`, and AgentCore does not verify its value.
- **Custom headers** must be allowlisted per runtime: at most 20 headers, `X-Amzn-Bedrock-AgentCore-Runtime-Custom-*`
  (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-header-allowlist.html).

### Endpoint override

The SDKs and Tools reference lists Boto3 and the JS v3 SDK as supporting service-specific endpoints
(https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html).

- **Variable names.** The environment variable is `AWS_ENDPOINT_URL_` plus the serviceId, uppercased with spaces
  turned into underscores: `AWS_ENDPOINT_URL_BEDROCK_AGENTCORE` and `AWS_ENDPOINT_URL_BEDROCK_AGENTCORE_CONTROL`.
  **Unconfirmed in AWS's published table**, which has no AgentCore rows yet
  (https://docs.aws.amazon.com/sdkref/latest/guide/ss-endpoints-table.html). The names follow the documented rule.
- **Explicit overrides.** `endpoint_url=` (boto3) and `endpoint:` (JS v3) take a URL with a path. The test suite
  drives `@aws-sdk/client-bedrock-agentcore` and `-control` 3.1181.0 against `http://127.0.0.1:<port>/agentcore`
  and `/agentcore/control`.
- **Signatures.** An SDK pointed at a third party still signs with SigV4. The third party cannot verify a signature
  made with real AWS credentials, because only AWS holds the secret. It can verify a signature made with credentials
  it issued itself, and camelRun does exactly that (section 3).

### What can be exported

| Data | API | Notes |
|---|---|---|
| Runtime config | `ListAgentRuntimes`, `GetAgentRuntime`, `ListAgentRuntimeEndpoints` [CP] | artifact (container URI or code S3), protocol, `environmentVariables` (returned), authorizer, network, lifecycle |
| Harness config | `ListHarnesses`, `GetHarness` [CP] | model, system prompt, tools (remote MCP URL and headers), skills, hooks |
| Gateways and targets | `ListGateways`, `GetGateway`, `ListGatewayTargets`, `GetGatewayTarget` [CP] | full `targetConfiguration` plus credential provider *types* |
| Credential providers | `List/GetOauth2CredentialProvider`, `List/GetApiKeyCredentialProvider` [CP] | secrets are **not** returned: only Secrets Manager ARNs |
| Memory config | `ListMemories`, `GetMemory` (view=full) [CP] | strategies, namespaces, expiry, KMS key |
| Memory events | `ListActors`, `ListSessions`, `ListEvents` with `includePayloads` [DP] | |
| Memory records | `ListMemoryRecords` (needs `namespace` or `namespacePath`) [DP] | |
| Runtime session history | none | sessions are ephemeral microVMs; conversations survive only if the agent wrote them to Memory |

Limits (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/bedrock-agentcore-limits.html):

- **Invocations:** 100 MB payload. A synchronous call has 15 minutes and a stream 60 minutes.
- **Sessions:** 15 minutes idle (default) and an 8-hour maximum on microVMs.

Pricing: https://aws.amazon.com/bedrock/agentcore/pricing/

## 2. Design: what is built and what is not

**InvokeAgentRuntime is not emulated.**

- **Why.** The payload is whatever the customer's container accepts, and the response is whatever it returns.
  Mapping it onto a camelRun agent would give the right shape with different behaviour: the customer's code would not
  run.
- **What the customer does instead.** The agent's logic moves into a camelRun definition (instructions plus tools)
  and the app calls `POST /v2/agents/:key/runs`.
- **What the facade answers.** `InvokeAgentRuntime`, `InvokeHarness` and the rest of Runtime answer
  `501 NotImplementedException`, naming the camelRun alternative.
- **`InvokeHarness`** was also left out. A harness has no customer code, so its config could map onto a definition,
  but invoking it needs AWS event-stream framing. The importer converts harnesses into definitions instead.

**The importer** is what a migrating customer runs once (or a few times: it is idempotent).

**The Memory API** is kept because both conditions for it hold:

1. **It maps cleanly.** Events, records and namespaces are plain rows in a per-tenant SQLite Durable Object.
2. **The real SDK can authenticate.** camelRun issues SigV4 keys and verifies the signatures itself (tested with the
   JS v3 SDK).

Agent code that uses AgentCore Memory, such as the Strands `AgentCoreMemorySessionManager`, the Python `MemoryClient`
or direct boto3 calls, keeps working with two environment variables and a camelRun key. That code may run anywhere,
including as camelRun webhook tools.

## 3. Auth

| Route | Credential |
|---|---|
| `/agentcore/*`, `/agentcore/control/*` | SigV4 with a camelRun access key, **or** `Authorization: Bearer <camelRun API key>` (raw HTTP) |
| `POST/GET /v2/agentcore/access-keys`, `DELETE /v2/agentcore/access-keys/:id` | camelRun tenant API key |
| `POST /v2/import/agentcore` | camelRun tenant API key with `agentcore:write` (and the scopes the writes need: definitions, agents, skills) |

**Minting a key.** `POST /v2/agentcore/access-keys` mints a camelRun API key through `POST /v2/tokens`, with the
scopes in the request (default `agentcore:*`; the caller must be able to grant them). It returns:

- `accessKeyId`: `CRAK_<tenantId>_<16 hex random><24 hex tag>`. The tag is an HMAC over the tenant id and the
  random part, keyed from `VAULT_SECRET`.
- `secretAccessKey`: 240 random bits

The tenant's `AgentCoreDO` stores `{v, tenantId, accessKeyId, secret, apiKey}`, AES-GCM sealed with `VAULT_SECRET`
(format `b1.`). The version, tenant id and access key id are the AES-GCM additional data, so a sealed value copied to
another record does not open, and the decrypted identity is checked against the record. Only `b1.` records open; this
code never shipped another format. The secret is shown once.

**Verifying a request** (`caller.ts`, `sigv4.ts`):

1. Refuse presigned URLs (`X-Amz-Signature` and friends in the query) and `X-Amz-Security-Token`: camelRun access
   keys have no session token.
2. Parse `Authorization` strictly: exactly `Credential`, `SignedHeaders` and `Signature`, once each. Two
   `Authorization` headers arrive comma-joined and fail here. The credential date must be a real calendar date, and
   `SignedHeaders` lowercase, sorted, unique and including `host` and `x-amz-date`.
3. Check the access key id's tag. A made-up id, or a real id with another tenant id swapped in, is refused here,
   before any Durable Object is addressed, so anonymous traffic creates no storage. A forged bearer API key or agent
   token for a made-up tenant reaches its `TenantDO`, which checks `sqlite_master` for a tenant table and returns
   without creating its schema (`verifyApiKey`, `verifyAgentToken`, `getProfile`, the combined run checks, and
   `getChannelInternal`, which channel ingress reaches before authentication), on every route, not just these.
4. Read the access key record (a read; it creates no schema and writes nothing) and unseal it.
5. Recompute the signature over the canonical request. The canonical URI is the wire path, each segment encoded
   again. The query is re-encoded and sorted, and only the signed headers are used. The payload hash is always the
   SHA-256 we compute over the body. If `x-amz-content-sha256` is sent, it must be that same lowercase 64-hex digest:
   empty values, `UNSIGNED-PAYLOAD` and `STREAMING-*` are refused, so one signature never covers two bodies.
6. Check that `X-Amz-Date` is a valid time within 15 minutes, matches the scope date, and that the scope's service is
   `bedrock-agentcore`.
7. Authenticate the wrapped API key like a bearer token. Deleting the access key or the API key revokes it at once.
8. Only then record `last_used_at` (at most once a minute), so failed signatures never mark a key as used.

**Known gaps:**

- A captured request can be replayed within the 15-minute window, as with AWS.
- The tenant id is visible in the access key id.

**Scopes.** Reads need `agentcore:read`; writes need `agentcore:write`. Only tenant API keys reach the facade, key
management and the importer: agent tokens, OAuth tokens and the admin key are refused. Minting an access key needs
`tokens:write`, and `POST /v2/tokens` refuses scopes the caller does not hold.

**Errors** follow rest-json: `X-Amzn-ErrorType`, plus a body `{"__type", "message"}` that adds `reason` for
`ValidationException`. The SDKs raise them as typed exceptions (`ResourceNotFoundException`, `ValidationException`,
`InvalidSignatureException`, `UnrecognizedClientException`, `AccessDeniedException`, `NotImplementedException`).

## 4. Coverage matrix

| Operation | Status | Notes |
|---|---|---|
| **Data plane: Memory** | | |
| CreateEvent | yes | payload validated (1–100 items, one of conversational/blob/json); `clientToken` idempotent; branches; metadata |
| ListEvents | yes | newest first; `includePayloads`; `filter.branch` (+ parents); `filter.eventMetadata` (EQUALS_TO, EXISTS, NOT_EXISTS); keyset pagination |
| GetEvent, DeleteEvent | yes | |
| ListActors, ListSessions | yes | `ListSessions.filter` ignored |
| BatchCreateMemoryRecords, BatchUpdateMemoryRecords, BatchDeleteMemoryRecords | yes | per-record success/failure; `recordExpirySpecification` ignored |
| ListMemoryRecords | yes | `namespace` (exact, or prefix if it ends in `/`), `namespacePath` (hierarchical), strategy and metadata filters |
| RetrieveMemoryRecords | partial | lexical: SQLite FTS5 (porter stemming, BM25) over every record of the memory that passes the filters, scores normalized to (0, 1]; **no embeddings**, so paraphrases without shared words do not match |
| GetMemoryRecord, DeleteMemoryRecord | yes | |
| IngestData, StartMemoryExtractionJob, ListMemoryExtractionJobs | no | camelRun runs no managed extraction strategies |
| **Control plane: Memory** | | |
| CreateMemory | yes | `memoryId` = `<name>-<10 chars>`; strategies stored with ids and default namespaces; ARNs use a stable fake account id per tenant; KMS, role and stream settings ignored |
| GetMemory, ListMemories, DeleteMemory | yes | |
| UpdateMemory | partial | description, expiry, add/modify/delete strategies (description and namespaces); applied in `AgentCoreDO` against the row that was read (an etag that changes on every write), merging only mutable fields, so identity and import source are never written back; a memory changed or recreated meanwhile answers `ConflictException` |
| **Runtime, Harness** | no (501) | by design; import and use `/v2/agents/:key/runs` |
| **Gateway, Identity, Code Interpreter, Browser, Policy, Evaluations, Registry, Payments, Web Search, the remaining control plane** | no (501) | the importer moves gateway MCP targets; see the guide for the camelRun equivalents |
| Unknown paths | 404 `UnknownOperationException` | |

Importer translation:

| AgentCore | camelRun | Notes |
|---|---|---|
| Agent runtime | definition `agentcore-<name>` | model from `MODEL_ID`-style env vars through `modelMap`; instructions from `SYSTEM_PROMPT`-style env vars, else a placeholder; other env var **names** reported, values never copied |
| Runtime container/code, MCP/A2A protocol, VPC mode, JWT authorizer | not moved | reported in `cannotMove` / `manualSteps` |
| Harness | definition `agentcore-harness-<name>` | system prompt → instructions; model through `modelMap`; `remote_mcp` → `mcpServers` (headers only with `copyMcpHeaders`); browser → `browser`; code interpreter → `bash` and `files`; gateway → its imported MCP targets; inline functions, hooks, skills reported |
| Gateway `mcpServer` target | MCP server, attached to every imported definition | OAuth/API-key credentials reported (not exportable) |
| Gateway OpenAPI, Smithy, Lambda, API Gateway, HTTP targets | not moved | reported with what to do instead |
| Memory | facade memory with the same id and strategies | events keep their AWS ids; re-import does not duplicate; a memory id that already exists from another source (account or region) is refused with `SourceCollision`, never merged. The check and the claim are one `AgentCoreDO` call, so concurrent imports cannot both pass, and every event and record write names the source, so a memory deleted and recreated from another source mid-import refuses the rest |
| Memory session (conversational events) | keyed agent `agentcore.<memory name>.<hash>`, the hash over the source memory ARN, actor and session, on `sessionDefinition` (or the only imported definition), history via `import-history` | plain text turns and the Strands JSON encoding (toolUse/toolResult → tool calls and results); branches other than main are not replayed |
| Memory records | facade records, plus skill `agentcore/memory-<name>-<digest>`, the digest over the source memory ARN so two sources never share a skill (one reference file per namespace, ≤ 480 KiB) | the skill is **not attached** to agents, because records of different end users share it |
| Credential providers, runtime sessions, CloudWatch | not moved | |

## 5. Importer security

- **Credentials.** The importer accepts an STS session (`accessKeyId`, `secretAccessKey`, `sessionToken`). Long-term
  keys are accepted only together with `assumeRole`. They then sign one `sts:AssumeRole` call (900 seconds), and the
  rest of the import uses the session that call returns.
- **Never kept.** Credentials stay in the request's memory. They are not stored, logged or returned. Every error
  string from AWS is scrubbed of the credentials, of anything shaped like an access key id, and of long base64 runs.
- **Egress.** `region` must match `^[a-z]{2}(-[a-z]+)+-\d{1,2}$`. Each URL is built as
  `https://<service>.<region>.amazonaws.com` and checked again. Redirects are not followed, and each call times out
  after 30 s.
- **Bounded reads.** Every body is read with a byte cap enforced while streaming (a declared `Content-Length` over
  the cap is refused unread; a chunked body is cancelled as soon as it passes the cap): the import request 64 KiB,
  an access-key request 8 KiB, an AWS JSON response 16 MiB, an STS response 64 KiB. Budgets across pages: one
  listing of summaries 8 MiB, one session's events 24 MiB, one memory's records 24 MiB. Pages are consumed one at a
  time; before each call the record limit and the remaining budget are checked, and the call may read only what is
  left of the budget. Pagination also stops at `limits.pages` and when AWS repeats a `nextToken`. Every stop is
  reported in `truncated`.
- **Imported data is validated** like data written through the API: event and record metadata, namespaces,
  strategies and sizes. What fails is skipped and counted in `warnings`.
- **Test coverage.** The fake AWS in the test echoes the secret and session token in an error. The test then checks
  that neither appears in the responses, in the Durable Object files on disk, or in the worker logs.
- **Size limits:**
  - request body: 64 KiB
  - Memory API body: 2 MiB
  - event: 256 KiB of UTF-8 for payload, metadata and branch together
  - metadata: events take `stringValue` (up to 15 keys); records take `stringValue`, `stringListValue` (20 strings),
    `numberValue` and `dateTimeValue` (up to 20 keys); strings up to 256 characters; unknown members are refused;
    8 KiB per event, 16 KiB per record
  - record: 48 KiB for text, metadata, namespace and strategy together, checked again after `BatchUpdateMemoryRecords`
  - memory resource: 6 strategies, 6 namespaces and templates per strategy (1,024 characters each), 64 KiB in all,
    checked again after `UpdateMemory`
  - per tenant: 100 memories, 20 access keys
  - per memory: 500,000 events and 100,000 records
  - per session: 20,000 events
  - import: `limits.sessions` (200), `limits.eventsPerSession` (1,000), `limits.records` (5,000) and
    `limits.pages` (50); anything cut is listed in `truncated`
- **Reads are bounded.** Filters, ordering and keyset pagination run in SQLite; payloads are only read when returned.
  A page reads about one row per item returned (measured: `ListEvents` with `maxResults: 1` over 2,000 events of
  8 KiB reads 2 rows and 220 bytes; each 100-event page reads 102 rows). A metadata filter on events scans the
  session's rows in SQLite (no payloads). Retrieval matches the memory's FTS token together with the query terms
  (`mtoken : "<memory>" AND text : (...)`), so it reads rows in proportion to the memory's records that contain a
  query term, not the tenant's: measured, a 32-term query in a 50-record memory next to a 21,000-record memory with
  the same words reads 150 rows; the same query in the large memory reads about 63,000 rows and returns 100 (15 KB).
  Nothing is skipped.
- **Timestamps** must be 1970-01-01 through 9999-12-31; they are stored as safe-integer milliseconds, so every
  cursor (the sort key of the last row) decodes again.
- **Expiry.** Events expire `eventExpiryDuration` days after they were stored, records at `expiresAt`. Expired rows
  never count toward quotas, never deduplicate a `clientToken`, and are never returned. Each write first deletes up
  to 500 expired events of its memory; `AgentCoreDO`'s own alarm (every 6 hours while it holds data, every 30 s while
  a backlog remains) deletes the rest, up to 2,000 records and 2,000 events per run (separate budgets, so an event
  backlog cannot starve records). It is not `AgentDO`, so it does not use `AlarmJobs`.
- **Tenant isolation.** The `AgentCoreDO` name is derived from the authenticated tenant id only. The object creates
  its schema on the first write, after authentication. There is one schema and no upgrade path: nothing was deployed
  before it, so there is no older `AgentCoreDO` data to convert. A later shape change follows the usual
  expand/contract rule. Importer writes go
  through the caller's own `/v2` routes, so the usual scopes and admission checks apply.
- **The sandbox has no egress allowlist.** Imported definitions can call any MCP URL. The `bash`/`browser` builtins
  that stand in for Code Interpreter and Browser reach the open internet, unlike a VPC-mode AgentCore runtime.

## 6. Deployment notes

- `AgentCoreDO` is a new SQLite Durable Object class: binding `AGENTCORE_DO`, migration tag `agentcore-compat-v1`, in
  all four worker configs. Without the binding, the facade answers 503.
- The ingress forwards `run.camelai.com/agentcore/*` unchanged. Host and path are part of the signature.
- Dev dependencies `@aws-sdk/client-bedrock-agentcore` and `@aws-sdk/client-bedrock-agentcore-control` (Apache-2.0)
  are used by the tests only.

### Recovery

Cloudflare does not allow rolling a Worker back to a version from before a Durable Object migration, and deleting
`AgentCoreDO` to undo it would destroy its data. So recovery from a bad release goes forward:

1. Keep the `AgentCoreDO` class export, the `AGENTCORE_DO` binding and the `agentcore-compat-v1` migration in every
   config. Never remove them in a recovery deploy.
2. Set `AGENTCORE_COMPAT_ENABLED=false` (also `0`, `off`, `no`) as a Worker variable. Every AgentCore route then
   answers 404: `/agentcore/*`, `/agentcore/control/*`, `/v2/agentcore/*` and `/v2/import/agentcore`. Unset means
   enabled. The rest of `/v2` is unaffected, and the data stays where it is.
3. Fix forward and deploy, then remove the variable. The cleanup alarm keeps running while the routes are off.

`tests/agentcore-expiry.test.ts` turns the switch off and on across restarts and checks the data survives.
