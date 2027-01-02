# Tools

An agent's tools are how it acts. This page covers the v2 runtime (`/v2`): where an agent's tools come from, what a
webhook tool receives and answers, MCP servers, the built-in suites and how to narrow them, tool search, code mode,
what goes into the system prompt, approvals, and the sandbox policies (network, read-only workspace, sandbox
environment) that limit what the tools can do. The fields below go on `PUT /v2/agents/:key` and, except where noted,
on a definition (`PUT /v2/definitions/:slug`). The [v2 API reference](../../v2/docs/API_V2.md) has the full request
shapes.

## Where tools come from

| Source | Set with | Tool names |
| --- | --- | --- |
| Custom tools | `tools: [...]` | the names you give them |
| MCP servers | `mcpServers: [...]` | `<server>__<tool>` |
| Built-in suites | `builtins: [...]`, narrowed by `builtinTools` | `bash`, `read`, `web_fetch`, … (see [Built-ins](#built-ins)) |
| Skills | `skills: [...]` or `builtins: ["skills"]` | `read_skill`, `search_skills` |
| Tool search | `builtins: ["tool_search"]`, or any deferred tool | `tool_search` |
| History | always on; `history: { "enabled": false }` opts out | `history_search`, `history_read`, `history_list` (see [History](#history)) |
| A channel | the agent answers on an adapter channel | `send_channel_message` |

An agent with none of these has only the history tools: `builtins` defaults to `[]`. The same selection applies to the model, to
`codemode` scripts and to workflow `camelrun.tool` (`wf.tool`) calls: a tool that is not enabled is `403 tool_not_enabled` there.

## Custom tools

```json
{
  "tools": [
    {
      "name": "lookupOrder",
      "description": "Look up an order by id",
      "parameters": { "type": "object", "properties": { "orderId": { "type": "string" } }, "required": ["orderId"] },
      "url": "https://tools.example.com/lookup-order",
      "headers": { "Authorization": "Bearer …" }
    }
  ]
}
```

A custom tool is `{ name, description?, parameters?, url?, headers?, requiresApproval?, deferred?, async?,
callbackTimeoutMs?, client? }`. `parameters` is a JSON Schema for the arguments (an empty object schema when left
out). Who runs the call depends on the other fields:

| Fields | Who runs it |
| --- | --- |
| `url` | your HTTPS endpoint, called by camelRun ([webhook tools](#webhook-tools)) |
| `url`, `async: true` | your endpoint, which may answer later ([webhook tools that answer later](#webhook-tools-that-answer-later)) |
| no `url`, a WebSocket client registered the name | your process, over the agent's WebSocket ([local tools](#local-tools-over-the-websocket)) |
| no `url`, `client: true` | the caller, through a pending input ([client tools](#client-tools-client-true)) |

A tool with none of these fails each call with `Tool '<name>' has no webhook url and no connected WebSocket client
registered it`.

`requiresApproval: true` makes every call wait for an approval ([Approvals](#approvals-approvalrequired)).
`deferred: true` leaves the tool out of the model's tool list until it finds it with `tool_search`
([Tool search](#tool-search)).

### Webhook tools

camelRun POSTs each call to `url` as JSON:

```json
{
  "callId": "call_…",
  "agentId": "agt_…",
  "runId": "run_…",
  "name": "lookupOrder",
  "args": { "orderId": "A-1001" },
  "origin": { "…": "only on a channel turn: the channel, conversation and sender" }
}
```

with the headers `Content-Type: application/json`, `X-CamelRun-Agent: <agentId>`, `X-CamelRun-Run: <runId>` and your
`headers` (which can override the first three). The request is not signed: authenticate it with a secret of your own
in `headers`. (The signed identity token is for MCP servers with `auth: { type: "runtime" }`, see
[Identity](#identity-who-a-call-is-for).)

What you answer becomes the tool result:

- A 2xx with a JSON body is the result, shown to the model as JSON text. A body that is not JSON is the result as text.
- A body of the form `{ "content": [{ "type": "text", "text": "…" }, { "type": "image", "data": "<base64>",
  "mimeType": "image/png" }] }` is passed as those blocks, so the model sees the images.
- Any other status fails the call: the model reads `Webhook tool '<name>' returned HTTP <status>: <body>`.

Limits: the URL must be `https://` on a public host name (no credentials in it, no private, reserved or local
addresses; see [Outbound calls](#outbound-calls)); redirects are not followed; the call has 10 seconds; at most 1 MiB
of the response is read. A tool that needs longer answers `202` and posts its result later.

### Webhook tools that answer later

With `async: true` the request body also carries a callback:

```json
"callback": {
  "url": "https://run.camelai.com/v2/tool-callbacks/<callId>",
  "method": "POST",
  "token": "<jwt>",
  "expiresAt": 1764680000000
}
```

- Answer `202 Accepted` and the call parks until you post its result, or until `callbackTimeoutMs` passes (default 1
  hour, from 1 second to 24 hours). Nothing in camelRun waits in memory meanwhile.
- Any other 2xx is the result at once; any other status fails the call, as for a plain webhook tool. Without `async`, a
  `202` is an ordinary result.
- Post the result to `callback.url` with `Authorization: Bearer <token>` and `{"result": <json>}` or `{"error":
  "message"}`. The first answer wins: `200 {"status":"accepted"}`, then `200 {"status":"duplicate"}` for repeats, so
  retries are safe. `401` is a bad or expired token, `403` a token for another call, `400` a malformed body, `413`
  a body over the size limit (a result over 1,000,000 bytes fails the call), `410 tool_call_closed` a call that timed
  out, was cancelled or never existed.
- The token is an EdDSA JWT signed with the runtime's tool identity key (published at `GET /v2/.well-known/jwks.json`),
  audience `camelrun:tool-callback`, with claims `tenant`, `agent`, `req` (run id) and `tcid` (call id). It expires a
  minute after the call's deadline. A deployment without a tool identity key fails async calls with
  `503 tool_identity_unavailable` rather than send them without a callback.
- A call that times out fails with `Timed out waiting for the callback of webhook tool '<name>'`. Stateless runs
  (`POST /v2/runs`) have no durable waits, so `async` does not apply there.

### Local tools over the WebSocket

The TypeScript SDK serves tools from your process. A tool defined with `execute` and no `url` is registered on the
agent's WebSocket (`GET /v2/agents/:idOrKey/ws`) when you upsert or get the agent with it:

```ts
import { CamelRun, defineTool } from "@camelai/run";

const weather = defineTool({
  name: "weather",
  description: "Today's weather in a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny" }),
});

const client = new CamelRun();
const agent = await client.agents.upsert("support", { tools: [weather] });
```

On the wire the client sends `{"type":"register_tools","tools":["weather"]}`; each call arrives as `{"type":
"tool_call","callId","name","args"}` and is answered with `{"type":"tool_result","callId","result","error"}`. The call
parks while your process works, for at most 5 minutes; a result is at most 1 MB of JSON. If the socket closes, the
call fails at once (`Tool WebSocket closed …`), and the model may call the tool again. A local tool only runs while
your process is connected: for runs started by schedules, channels or other clients, use a webhook tool.

### Client tools: `client: true`

A custom tool with `client: true` and no `url` is run by whoever drives the agent, for as long as a person might take.
When no WebSocket client registered it, the call parks on a pending input of kind `question` whose `prompt` is
`{ clientTool: true, tool, args }`. The run reads `input_required` and gives up its concurrency slot. Answer it with
`POST /v2/agents/:idOrKey/inputs/:inputId`:

- `{ "answer": { "content": [{ "type": "text", "text": "…" }] } }`, or any JSON value: the tool result.
- `{ "answer": { "is_error": true, "error": "message" } }`: a failed call with that message.
- `{ "approved": false }`: the call is declined (`Client tool '<name>' was declined by the client.`). Add
  `"message": "…"` (at most 4,000 characters) to give the model a reason: `Client tool '<name>' was declined by the
  client: …`.

The input expires after 14 days; the model then gets an error result and the run goes on. A client tool cannot be
called directly by a workflow (`409 tool_requires_input`). This is how the Managed Agents and OpenAI Agents facades
run their custom tools.

## An agent's own MCP servers

```json
{
  "credentials": ["docs-reader"],
  "mcpServers": [
    { "name": "docs", "url": "https://mcp.example.com/mcp",
      "auth": { "type": "credential", "credential": "docs-reader" },
      "allowTools": ["search", "read_page"] }
  ]
}
```

An entry is `{ name, url, headers?, auth?, audience?, allowTools?, denyTools?, deferred? }`.
camelRun connects over Streamable HTTP (falling back to plain JSON-RPC for simple HTTP servers), lists the server's
tools before the run, and registers each as `<name>__<tool>` (`docs__search`). `allowTools` keeps only the listed
remote names; `denyTools` drops names, after `allowTools`. Tool results keep their text and image blocks.

MCP tools are deferred by default: they are not in the model's tool list until it finds them with `tool_search`, which
is then enabled for the agent. `deferred: false` on a server offers its tools up front.

An unreachable server is never silent. A deferred server (the default) gives a `run_warning` event with code
`mcp_server_unavailable` naming it, and its tools are missing for that run; discovery is tried again on the next run.
A server with `deferred: false` fails the run at its start with `502 mcp_server_unavailable`.

Discovery has 15 seconds, a call 5 minutes, and a response is read up to 4 MiB; the URL follows the same rules as a
webhook tool's ([Outbound calls](#outbound-calls)).

### Bearer credentials

Store the token without the `Bearer ` prefix as a [proxied credential](proxied-credentials.md). In the example,
`docs-reader` allows `mcp.example.com` and includes `header` in `inject` (the default). Attach the credential to
the agent or its definition as shown. Leave `Host` and `Authorization` out of `headers`.

camelRun adds the bearer header on the server side for discovery and tool calls. Every request checks the
attachment, the credential's current policy and the agent's network policy. Use HTTPS on port 443.
Rotation takes effect on the next request. Deleting and recreating a key requires a new attachment.

Only allow servers you trust with the token. The model receives tool descriptions and results. camelRun blocks
literal echoes of the bearer token, but a server could return the token in another encoding. Agent and definition
reads show the credential name and mask any literal header values with `***`.

### Identity: who a call is for

With `auth: { type: "runtime" }`, every request to the server carries `Authorization: Bearer <jwt>`, a token the
runtime signs (EdDSA, keys at `GET /v2/.well-known/jwks.json`, valid for 2 minutes). Its claims:

| Claim | |
| --- | --- |
| `iss` | the runtime's issuer (`https://<host>/v2`) |
| `aud` | the server URL's origin and path; or the entry's `audience`: an http(s) `audience` must be on the server URL's origin (else the call fails with `invalid_mcp_audience`), and any other `audience` is sent as `<tenant>:<audience>` unless it already starts with `<tenant>:` or `urn:camelrun:<tenant>:` |
| `sub` | the agent's `toolIdentity.subject`, else the agent id |
| `tenant`, `agent`, `definition?` | the account, the agent, its definition |
| `ctx` | the agent's `toolIdentity.context`, when set |
| `req`, `tcid` | the run and the tool call (on calls) |
| `act` | the run's `actor`, when the caller set one (`POST /v2/agents/:idOrKey/runs` with a tenant key) |
| `approval` | `{ input, by: { id }, at }` once a person approved the call |
| `origin` | a channel turn's channel, conversation and sender |

`toolIdentity: { subject, context? }` is set on the agent upsert. Verify the token's signature, issuer, audience and
expiry, **and that `tenant` is your account's tenant id**; then authorize from `sub`, `ctx` and `act`, never from ids in
the model's arguments. One key signs every tenant's tokens, and `sub` and `ctx` are whatever the agent's tenant set:
any tenant can make an agent that calls your URL, so without the `tenant` check another account's token can pass for
one of yours. Pick keys from the JWKS by the token's `kid`: during rotation the set can contain several keys.

A runtime server can also ask for input mid-call: an approval (`agent-runtime/approval`) or an MCP elicitation becomes
a pending input on the run, and the call resumes when it is answered. Plain MCP servers get only the `headers` you set.

### Runtime access tokens

To use [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068.html), opt in per MCP server on an agent or definition.

```json
{
  "name": "reports",
  "url": "https://tools.example.com/mcp",
  "auth": { "type": "runtime", "tokenFormat": "rfc9068" }
}
```

The token type becomes `at+jwt`. The `client_id` is `urn:camelrun:<tenant>:agent:<agent>` even when the
subject is customized. A run actor appears as `act: { sub: "<actor>" }`. The other claims and two-minute
lifetime stay the same. No OAuth scopes are negotiated in this direct flow. The server decides which
operations the tenant, agent and actor can use.

Configure the expected issuer and audience on your server. Use the issuer's OIDC discovery path to look up
its verification keys. This endpoint publishes workload metadata only. It provides no interactive login.
For example, with `jose` on a deployment using the default Ed25519 key, initialize the verifier once.

```ts
import { createRemoteJWKSet, jwtVerify } from "jose";

const issuer = "https://run.camelai.com/v2";
const response = await fetch(issuer + "/.well-known/openid-configuration");
if (!response.ok) throw new Error("Discovery failed");
const metadata = await response.json();
if (metadata.issuer !== issuer) throw new Error("Unexpected issuer");
const keys = createRemoteJWKSet(new URL(metadata.jwks_uri));

export async function verifyToolToken(token: string, expectedTenant: string) {
  const { payload } = await jwtVerify(token, keys, {
    issuer, audience: "https://tools.example.com/mcp", typ: "at+jwt",
    algorithms: ["EdDSA"],
    requiredClaims: ["sub", "client_id", "iat", "exp", "jti"],
  });
  if (payload.tenant !== expectedTenant) throw new Error("Unexpected tenant");
  return payload;
}
```

Use `["RS256"]` on a deployment configured for RSA. Take `expectedTenant` from trusted server configuration.
Deploy the verifier before switching callers. For a gradual migration, keep the legacy verifier separate and
select it only for callers still configured for legacy JWTs. To roll back, restore the legacy verifier and omit
`tokenFormat` or set it to `"legacy"`.

## Built-ins

`builtins` turns on suites of tools that camelRun answers itself:

| Suite | Tools |
| --- | --- |
| `files` | `read`, `write`, `edit` or `apply_patch`, `list_files`, `grep_files`, `delete_file`, `repo_checkpoint`, `repo_restore`, `repo_history`, `repo_diff`, `view_image` |
| `bash` | `bash` (a command in the agent's sandbox VM, in `/workspace`) |
| `images` | `render_image` (an SVG rendered to a PNG in the workspace, shown to the model) |
| `browser` | the `browser_*` tools: interactive sessions and one-shot `browser_markdown`, `browser_screenshot`, `browser_snapshot`, `browser_extract`. See [Browser sessions](browser.md) |
| `web_fetch` | `web_fetch` (`{ url, maxChars? }`: one HTTP(S) URL, up to 5 redirects, 30 seconds) |
| `web_search` | `web_search` (`{ query, limit? }`, see [Web providers](#web-providers)) |
| `web_extract` | `{ url, schema, prompt? }` for structured page data |
| `web_screenshot` | `{ url, fullPage?, includeImages?, path? }` for a PNG and optional image links |
| `codemode` | `codemode` (a script that calls the other tools, see [Tools from code](#tools-from-code-codemode)) |
| `delegate` | `delegate`, `spawn_agent`, `send_message`, `wait_agent` (child agents; a child never gets `delegate`) |
| `workflows` | `run_workflow` |
| `human` | `ask_human` (a question that pauses the run until answered) |
| `skills` | `read_skill`, `search_skills` (also on whenever `skills` lists any) |
| `tool_search` | `tool_search` |

`files` and `bash` work on the same workspace: the file tools read and write the agent's repository, and `bash` runs
in a VM with it mounted at `/workspace`. `read` also reads attached skills' files under `/.skills/<slug>/`. `codemode` needs the deployment's code mode sandbox; without it the tool is not offered.

GPT-5 and newer models on the OpenAI and Azure Responses APIs see [`apply_patch`](files.md#the-agents-file-tools)
in place of `edit`. Other models see `edit`. Both keep `write` when enabled.

### History

Every agent can search its own conversation history, including the turns compaction took out of its context: the
history tools are on by default, whatever `builtins` holds, and on the Claude and OpenAI facades too. Every turn stays
verbatim; nothing is summarized ahead of time. `history: { "enabled": false }` on the agent (or its definition) turns
them off, and stops the index; `history: null` or `{ "enabled": true }` turns them back on. A delegated child keeps
its parent's opt-out. `builtins: ["history"]` is accepted and changes nothing, and `builtinTools` does not narrow them.

- `history_search` (`{ query, limit?, role?, run_id?, after?, before? }`): full-text search (words, stemmed, or
  `"quoted phrases"`), best matches first, each with a snippet, its position (the history `seq`), run id, role and
  date. The run making the call is left out. The tool returns JSON text with `query` and `hits`. With no matches,
  `hits` is an empty array. Searches including this agent report index `coverage` (`scannedThrough` and `newest`).
  Searches including stores report `storeIds`, `searchedAgents` and `skippedAgents`. With `scope: "all"`, each
  hit has a `source` of `self` or `store`.
- `history_read` (`{ position | run_id, before?, limit?, max_chars_per_message? }`): the messages around a position,
  or a run from its start, verbatim. A message longer than `max_chars_per_message` (default 4,000) is cut and says so.
- `history_list` (`{ limit?, before_position? }`): runs and compactions, newest first, with positions, dates and
  message counts.

The index is the agent's own (a full-text index in its Durable Object, about half the size of the text; the text is
read back from the transcript). It is updated after each run and, for older or imported history, on the first tool
call; a result says when the index is still catching up. The first 32,000 characters of a message are searchable;
`history_read` returns all of it. The history tools' own calls and results are not indexed. A compaction summary ends
with a `<history>` note: how many messages it replaced, their positions and dates, and some of what the user brought
up, so the model knows what to search for. The system prompt has one constant line naming the tools.
`GET /v2/agents/:id` shows `history: { enabled }` and `historyIndex` (`messages`, `scannedThrough`, `rowsWritten`).

While an agent's Durable Object still runs code from before the history tools (a deploy reaches each object within 24
hours), the agent simply has no history tools yet; setting `history` explicitly on it is refused with
`503 history_unconfirmed` (nothing changed), since that code would drop the setting.

### Narrowing: `builtinTools`

`builtinTools` (up to 256 names, `null` to clear) selects tools from the enabled suites. Custom, MCP and
skill tools, and `tool_search`, are not affected. Workflows use the exact names in the list.

To keep files and shell access alongside `camelrun.decide`, leave `builtinTools` unset on creation.
On an existing agent, send `{"builtinTools":null}` to clear a restriction. Both helpers are on by default.
Agent writes with only helper names in the allowlist return `400 invalid_request` unless you explicitly
select `builtins: ["codemode"]` or `builtins: []`. For narrower access, list individual tools such as
`read` and `bash` alongside the helper. The suite name `files` does not grant `read` in an allowlist.

With `files` enabled, listing `edit` also gives supported GPT models `apply_patch`, including in codemode.
An edit-only agent can update existing files. Adding a file requires `write`, deleting one requires
`delete_file`, and moving one requires both. If any operation is disallowed, the whole patch fails.
Listing `apply_patch` explicitly grants all four operations. Workspace policies and approval rules still apply.

Codemode exposes `camelrun.decide` and `camelrun.extract` by default. An agent or definition with a
`builtinTools` allowlist gets only the helpers it lists. For example, `{"builtins":["codemode"],"builtinTools":["camelrun.extract"]}`
keeps extraction and hides decisions, including `wf.decide`. Include any other built-in tools you need in the same list.
Use `[]` to exclude both helpers and all other tools governed by the list, or `null` to clear it. Runs inherit this setting.

```json
{ "builtins": ["files", "bash"], "builtinTools": ["read", "list_files", "grep_files", "bash"] }
```

It selects tools; it is not a sandbox. `bash` above can still write files. To stop writes, make the workspace
read-only ([Read-only workspace](#read-only-workspace-workspace)).

## Tool search

A deferred tool (a custom tool with `deferred: true`, an MCP server's tools unless it says `deferred: false`) is not
in the model's tool list. `tool_search` (`{ query, limit? }`, default 8) ranks the deferred tools by name, description
and parameters and loads the matches, which are offered from the model's next call and stay offered afterwards.
`tool_search` is enabled whenever the agent has a deferred tool, or with `builtins: ["tool_search"]`. Only the model
calls it; `codemode` scripts find deferred tools with `searchTools()`.

## Tools from code: `codemode`

With `builtins: ["codemode"]` the model can write one JavaScript script that calls many tools and returns only what it
needs, instead of a model round trip per call. Scripts run in an isolated QuickJS sandbox with 32 MiB of memory and a
15-minute active execution limit (excluding parked wait time; an optional first line `// @options: {"timeout_ms": 300000}`
sets a lower active-time cap up to 15 minutes). When all outstanding tool calls in a script are parked (such as
approvals, client/WebSocket/async `202` webhook tools, signed-MCP elicitation, or delegation via `delegate`/`wait_agent`),
the outer `codemode` call parks at `$0` and releases its sandbox until a result arrives, then replays deterministically
from its journal. Images that tools return inside a script are retained for up to 30 days across parks and attached to
the `codemode` result, so the model sees them.

### Tools in codemode

A script calls enabled tools with `await tools.<name>(args)`. Use `return await api("mcp")` to see MCP signatures
or an index of names for a large namespace. For a server named `crm`, `api("crm.lookup")` and
`api("mcp__crm__lookup")` describe the same tool. Call it with `await tools.crm__lookup(args)`.
Search deferred tools with `await api({ query: "lookup", namespace: "mcp" })`. The result is TypeScript text.
`tools.mcp.crm__lookup` and `tools.mcp__crm__lookup` call the same function as `tools.crm__lookup`.
The shorter `tools.mcp__lookup` works when only one server exposes `lookup`. Use the full name to pick a server.
For a name held in a variable, `await tools.mcp(name)` describes the tool and `await tools.mcp(name, args)`
calls it. Pass `{}` to run a tool without parameters. The same full and unambiguous short names work with
or without the `mcp__` prefix. You can also use `tools.mcp.call(name, args)` or
`tools.mcp.call({name, arguments: args})` unless a server provides a tool named `call`.

Some MCP tools wait for user input or approval. When codemode says a tool is direct-only,
call it by its full name as a top-level tool outside the script.

If an MCP tool returns too much data, request fewer fields or a smaller page. If the tool can write
files, have it save the full output and return a path. Slicing the result in the script happens too late.
The `@camelai/run` 0.23.x server helper checks the tool's JSON and the complete `CallToolResult`
against a 1,048,576-byte limit. Other servers may set different limits. camelRun accepts MCP response
bodies up to 4,194,304 bytes. Nested results must also fit in 2,000,000 bytes of JSON for replay,
including metadata and escaping.

For connection lookups, codemode also recognizes `list_connections` and `connections_list`,
or `find_connections` and `connections_find`. Exact names win. If `tools.camel__list_connections` is missing,
codemode tries `tools.camel__connections_list` on the same server first. It falls back to
`tools.camel__analysis_list_connections` only if that is the sole match. A bare name must identify one tool
across servers. Check availability with `"camel__list_connections" in tools`. Reading a missing member throws
before a truthiness check or optional call can run.

`tools.api`, `tools.searchTools` and `tools.ALL_TOOLS` alias the discovery globals. Existing scripts can still use
`searchTools()`, `describeTool()` and `describeNamespace()`.

Scripts can build URLs with `URL` (use ASCII or punycode hosts), encode forms with `URLSearchParams`, convert
UTF-8 with `TextEncoder` and `TextDecoder`, and copy data with `structuredClone` (without transfers).
Use `crypto.randomUUID()` for a version 4 UUID or `crypto.getRandomValues(new Uint8Array(32))` for
random bytes. Both are synchronous. `getRandomValues` fills and returns the same integer typed array,
up to 65,536 bytes per call. Each script gets fresh randomness. Replaying a parked script reproduces
its values so that tool arguments stay the same. `self` aliases `globalThis`. `crypto.subtle` is unavailable.
QuickJS has no `Intl`. For IANA time zones with daylight saving, use
`await formatDateTime(new Date(), "en-GB", {timeZone: "Europe/Madrid", timeStyle: "short"})`.

`grep_files` searches one line at a time. A pattern can start with `(?i)` for case-insensitive matching,
`(?m)` for multiline anchors or `(?s)` for dot-all mode. If the regex is invalid, the result includes a
`warning` and matches for the literal text.

With `files` enabled it also has `fs.readFile`, `fs.writeFile` and `fs.readdir`
on the repository. `await fs.list("/tmp")` (an alias for `fs.readdir`) lists immediate children, including files
created by bash while the VM is running. Use `list_files` for recursive listings. Large listings can be truncated.

If `read` or `fs.readFile` cannot find `uploads/web/photo.jpg`, check the exact name with
`await fs.readdir("uploads/web")`. Use `await fs.readdir("")` for the repository root. For a historical read,
use `await tools.list_files({ path: "uploads/web", recursive: false, at })` with the same ref or commit.

For classification, call `await camelrun.decide({ input: "refund", choices: ["billing", "support"] })`.
Read `choice`, `confidence` and `scores` from the result. The default is `cloudflare/clef-2`. Alternatives include `cloudflare/clef`, `cloudflare/clef-omni`,
`cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0`, `openrouter/typesafe/jev-1.14` and `openrouter/typesafe/jev-1.13`.
See [Decisions](decisions.md#in-v2-post-v2decisions) for structured questions and billing.

The model learns these from a `<codemode>` section of the system prompt, which lists the callable tools grouped by
namespace (`coding`, `repo`, `browser`, `delegate`, `skills`, `mcp`, `channel`). The section appears only when the
request offers the `codemode` tool, and names only the namespaces that have at least one tool a script can call. An
agent without `codemode`, or with no tools, gets no such section.

### Download a file in codemode

Use `JSON.parse(await tools.web_fetch({url}))` for page text or rendered Markdown. A direct binary
response gives a download hint. Use `fetch(url)` for original bytes, JSON or HTTP status and headers.
It makes a direct GET without Context.dev or Firecrawl. It accepts a URL string only.

```js
const path = "photo.jpg";
const response = await fetch("https://example.org/photo.jpg");
if (!response.ok) throw Error(String(response.status));
await fs.writeFile(path, await response.arrayBuffer());
image(await tools.read(path));
```

Replace the example URL with a public photo URL. HTTP errors resolve to a response. Inspect
`response.url` for the final URL and `response.headers.get("content-type")` for the media type.
Read the body once with `arrayBuffer()`, `blob()`, `text()` or `json()`. A timeout, a policy refusal,
more than five redirects or a body over 15 MiB rejects the call. The 30-second deadline covers
redirects and the body. Concurrent downloads share a 32 MiB host buffer budget, separate from the 32 MiB script heap. Process large downloads one at a time.

Enable `web_fetch` for this helper. Account or agent `webProviders.enabled: false` disables it.
Include `web_fetch` in any `builtinTools` allowlist. When that tool requires approval, use
`tools.web_fetch` to request it. Each hop must pass public HTTP(S), agent network and fetch domain rules.
The text tool's `maxChars` and `maxContentTokens` control text extraction only.

Enable `files` for workspace access. Both `fs.writeFile(path, content)` and
`tools.write({path, content})` accept strings, `Uint8Array` views and `ArrayBuffer` values.
Use a writable path. The file globals require the corresponding `write`, `read` or `list_files` permission.
If approval is required, use `tools.write({path, content})` with text, `tools.read({path})` or
`tools.list_files({path})`. Binary writes cannot request approval.
The string form `tools.read(path)` returns a data URL for PNG, JPEG, GIF and WebP.
The object form `tools.read({path})` keeps its usual text and attachment behavior.

## The system prompt

A run's system prompt is made only of these sections:

- `<skills>`: when skills are attached, an index of them, sorted by slug: each skill's slug, description and
  reference files, with a line telling the model to use `read_skill` and `search_skills`. Skill content is read on
  demand, not put in the prompt.
- `<codemode>`: as above, only when the `codemode` tool is offered.
- The agent's instructions, last. A native agent's `instructions` go in a tagged `<instructions>…</instructions>`
  section. The agents behind the compatibility facades (Managed Agents sessions, keys `cma_…`; OpenAI Agents, keys
  `oai_…`) get their `system` / `instructions` verbatim, untagged, as those platforms send it.

An agent's `language` (a BCP 47 tag such as `es-ES`) adds one fixed sentence after the instructions: `Language: reply
in Spanish (español) by default. If the person clearly writes in another language, reply in that language instead.`
Nothing else is added: no tool list (tools go to the provider as tool declarations), no date, no notes on who sent a
message. A channel turn marks its sender in the message itself, not in the system prompt.

## Approvals: `approvalRequired`

`approvalRequired` (up to 256 entries) names tools whose calls wait for a person before they run:

| Entry | Matches |
| --- | --- |
| `bash`, `web_fetch`, `lookupOrder`, `docs__search` | that exact tool (builtin, custom, or MCP `server__tool`) |
| `docs__*` | every tool whose name starts with `docs__`, including tools the server adds later |
| `*` | every tool |
| `!docs__search` | takes that one tool out of a `*` entry |

An exact entry always asks, even when the same name is also exempted: `!name` only lifts a prefix match.
`["docs__*", "!docs__search"]` asks for every `docs` tool but `search`. A custom tool's `requiresApproval: true` asks
in the same way. A client tool (`client: true`, no `url`) asks only when its own `requiresApproval` is set, since the
client answering it is already deciding.

An approval rule for `write`, `edit` or `delete_file` also gates `apply_patch`. One approval covers the whole patch.

A gated call creates an input of kind `approval` with `prompt: { tool, args, message }`, and the run reads
`input_required`. Answer with `POST /v2/agents/:idOrKey/inputs/:inputId`:

```json
{ "approved": false, "message": "Not on production." }
```

`approved: true` runs the call. A denial does not run it, and the model reads `Tool 'bash' was denied by human: Not on
production.` (or without the reason when there is no `message`, at most 4,000 characters). `message` is only for a
denial: with `approved: true` it is `400 invalid_request`. With the SDK, `agent.answerInput(inputId, { approved: false,
message: "Not on production." })`. An approval that nobody
answers expires after 14 days: the model reads that the user did not respond in time and the tool did not run, and
the run goes on. Workflows and other direct calls of a gated tool are refused with `409 tool_requires_input`.

## Outbound calls

Webhook tools, MCP servers and `web_fetch` are called from camelRun, not from the agent's sandbox. Webhook and MCP
URLs must be `https://` on a public host name, with no credentials in the URL and no private, reserved, loopback or
internal address (`invalid_webhook_url`). Webhook tools refuse redirects. MCP servers follow up to 5 redirects (a
`307` for a trailing slash, a moved endpoint), each hop checked by the same guard and, under a `network` policy, on
the server's own host or `allowedHosts`; a POST follows only `307` and `308`. The `Authorization` header, vault
credentials and every custom header go only to the server's own origin: a hop to another origin carries only the MCP
protocol headers, and the run records a `run_warning` (`mcp_redirect_credentials_dropped`). `web_fetch` takes HTTP and HTTPS URLs on public
hosts, checks up to 5 redirects on direct requests, has 30 seconds, and returns up to `maxChars` characters of the body (default
16,000), reading at most 2 MiB. The agent's `network` policy limits `web_fetch`, `web_search` and MCP redirects,
but not webhook tools or an MCP server's configured URL.

## Web providers

Connecting Context.dev or Firecrawl enables search, fetch, extraction and screenshots for native agents,
including existing agents. An explicit `search.provider` keeps its existing provider and fallback list.
Otherwise search tries Context.dev, Firecrawl, then the deployment's normal search plan. Page reads try
the same two providers for Markdown, then a direct GET. Without scraper credentials, explicitly enabled
`web_search` and `web_fetch` still work. An agent that gains search solely through an Exa, Brave or
Parallel credential uses that credential by default.

In **Models → Web tools**, or with `PATCH /v2/settings`, choose the scraper order. For example,
`{"webProviders":{"order":["firecrawl","context"]}}` puts Firecrawl first. A one-element list
uses only that scraper. In **Sessions**, an agent's session has the same choice in the **Tools**
section of its **Settings** tab, and `PUT /v2/agents/:key` accepts the same field.
The agent order replaces the account order. Send `webProviders: null` to clear a setting.
`webProviders: { enabled: false }` at either level disables all four tools. An agent cannot undo an
account disable. The `builtinTools` allowlist still applies. Swarm children and compatibility sessions
get only their explicitly granted tools.

The run's key scope applies to every credential lookup. Only an unscoped run can use the account's
Context.dev OAuth connection. An explicit key takes priority over OAuth. Removing the key restores OAuth.
A rejected OAuth token can refresh once on HTTP 401.

**Fallback and charges.** A missing credential, a connection refused before sending, or a definite
HTTP rejection (only a complete 401, 402, 403 or 429 without charge evidence) permits another
paid attempt. A timeout, any 5xx, an incomplete response, a job or charge receipt, or any 2xx stops paid fallback,
even for empty or invalid results. Only `web_fetch` can still try the free direct path. A later tool call
is a new request. Provider credits appear in `usage.credits` when reported. camelRun charges $0 for BYOK.

Results include `provider`, `sources`, `truncated`, `usage` and one of `items`, `pages`, `urls` or `data`.
Search retains `results` and fetch retains `url`, `status`, `contentType` and `body`.
Search sends supported domain filters upstream and checks returned links locally. Network policy and
`webTools.fetch` domain restrictions force direct page reads with checks at every redirect. Extraction
and screenshots refuse restricted requests because a remote browser controls its own redirects.
Extraction requires one URL and a JSON Schema object. Unrestricted multi-site answers are disabled.
Screenshots return an inline PNG. A screenshot scrape waits up to 120 seconds. `includeImages` adds page image URLs. Inline `data:` images are kept when they decode as PNG, JPEG or WebP within 5 MiB; any other collected image that fails URL or image checks is skipped. A PNG `path` must be writable.

## Network policy: `network`

```json
{ "network": { "allowedHosts": ["api.example.com", "*.example.org"], "packageManagers": true } }
```

`network` limits what an agent's tools can reach. `allowedHosts` (up to 256) are host names: `example.com` matches only
itself, `*.example.com` only its subdomains; no scheme, port, path or IP address. `null` clears the policy.

- `bash` and everything it runs reach only the allowed hosts, over HTTP and HTTPS. The VM starts with its internet off
  and an outbound gateway forwards allowed hosts only: no other port or protocol, no raw IP, and DNS never reaches a
  public resolver. `packageManagers: true` adds the package registries, code hosts and OS mirrors (npm, PyPI,
  crates.io, Go proxy, Maven, RubyGems, Packagist, GitHub, GitLab, Docker registries, Debian and Ubuntu mirrors).
- `web_fetch` fetches only allowed hosts, each redirect too; another host fails with `403 url_not_allowed`.
  `packageManagers` does not apply to it.
- `web_search` returns only results on allowed hosts. With an empty `allowedHosts` it runs no search and returns no
  results.
- `browser` is refused (`400`) under a network policy, because a page loads from any host. Leave the `browser` suite
  out, or exclude every `browser_*` tool with `builtinTools`.
- A denylist instead: `{ "network": { "blockedHosts": ["ads.example.com"] } }` reaches every host but those (up to
  100 exact host names, no wildcard: `example.com` does not block `www.example.com`). It cannot be combined with
  `allowedHosts` or `packageManagers`. The VM still sends only HTTP and HTTPS, through the gateway; `web_fetch` refuses
  a blocked host and `web_search` leaves out its results.

A VM booted under another policy is replaced, never reused, and delegated children inherit the parent's policy. A
camelfs backend that cannot limit egress refuses to boot a limited VM (`501 network_policy_unsupported`).

## Read-only workspace: `workspace`

```json
{ "workspace": { "readOnlyPaths": ["ref", "vendor/lib"] } }
```

`workspace: { readOnly?, readOnlyPaths? }` (set on the agent; `null` makes it writable again) is enforced by the
sandbox's mounts, so it holds for `bash` and everything a command runs. `readOnly: true` freezes the whole workspace;
it is never checkpointed and no command produces a commit. `readOnlyPaths` (at most 16, workspace-relative) freezes
only those subtrees; the rest is writable and committed as usual.

| Tool | Under a read-only policy |
| --- | --- |
| `bash` | writes fail with `EROFS` (`Read-only file system`) |
| `write`, `edit`, `apply_patch` | `workspace_read_only` if any destination or source to change is read-only |
| `delete_file`, `render_image`, browser screenshots saved to a `path` | `workspace_read_only` (removing a parent of a read-only path counts as a write) |
| `repo_checkpoint`, `repo_restore` | `workspace_read_only` under any read-only policy |

`/tmp` stays writable and local to the VM; it is never kept. A changed policy applies from the next command, on a new
VM. Delegated children inherit it. Only the Cloudflare Containers backend mounts read-only workspaces; another
backend fails the command with `501 workspace_read_only_unsupported`.

## Sandbox environments: `sandbox`

```json
{
  "sandbox": {
    "packages": { "pip": ["pandas", "nltk"], "npm": ["typescript"] },
    "setup": ["python -m nltk.downloader -d /opt/camelrun/env/nltk_data punkt"],
    "env": { "NLTK_DATA": "/opt/camelrun/env/nltk_data" }
  }
}
```

`sandbox: { packages?, setup?, env?, files? }` (set on the agent; `null` returns to the bare image) gives `bash` the
packages it needs without installing them on every run. The environment is built once, in a container of its own,
and every VM of the agent boots from a snapshot of it. Agents of the account with the same environment and network
policy share the build.

- `packages.system` installs Debian packages (`"units"`, or pinned `"units=2.24-1"`) from Debian trixie's signed
  archive on the Debian CDN (`deb.debian.org`). The exact versions the first build installed are recorded with the
  environment (`systemPackages` in its status) and pinned on every rebuild. apt runs as root at build time only, first, in a build container that reaches only the Debian mirror;
  setuid bits the packages add are stripped, and every command still runs as uid 1000. Packages the image already has
  (`git`, `curl`, `jq`, `python3`, ...) need no install. A package Debian does not have fails the build with
  `environment_package_not_found`.
- Every other step runs as the sandbox user (uid 1000), never as root, into `/opt/camelrun/env`, which is on every
  command's `PATH`: `pip` into a virtualenv, `npm install -g` under the prefix, `cargo install`, `go install`
  (camelRun fetches rustup or the Go toolchain when the image has none). `gem` is refused (the image has no Ruby).
- `setup` commands (strings, or `{ command, cwd? }`) run in order with `bash -e`; a nonzero exit fails the build. They
  run in a scratch `/workspace` that holds `files` (`{ path, data }`, base64) and is not kept.
- `env` (not secret) is set for the build and for every command. `PATH`, `HOME`, `CAMELFS_*` and the layout's own
  variables are refused.
- Under a limited `network`, pip, npm, cargo and go packages need `packageManagers: true` (those steps run under the
  agent's policy).

Saving the agent starts the build and answers `sandboxStatus`; `GET /v2/agents/:idOrKey` reports it too:
`{ envKey, state: "pending" | "ready" | "failed", error?: { code, message, logTail }, snapshotBytes?, buildMs? }`. A
command waits up to 10 minutes for a pending build, then fails with `503 environment_pending`; a failed build fails
it with `409 environment_failed` and the install log's tail. A command never runs on the bare image instead. A changed
environment builds at once; saving the same one again retries a failed build at most every 10 minutes.

Limits: 500 packages per manager, 50 setup commands of up to 64 KiB, 100 variables, 100 files (768 KiB of base64), 1
MiB as JSON in all, and 12 minutes for the install. A backend without container snapshots refuses it
(`501 environment_unsupported`).

Network, workspace and sandbox policies are confirmed, never assumed: each part of the platform that applies one
echoes it back, and a missing or different echo (code from before the policy, during a rollout) is refused with
`503 sandbox_policy_unconfirmed` before any command runs.

## Files in tool calls

Tool arguments and results are JSON (and images). Files move through the workspace: a tool takes a workspace path
as an argument, and `read`, `bash`, `view_image` and the rest work on it. Images in a result reach the model: from
webhook and local tools as `{ "content": [{ "type": "image", "data", "mimeType" }] }`, from MCP servers as their image
blocks, and from `view_image`, `render_image` and `browser_screenshot`. Each image is fitted to the model's limits and
stored outside the conversation.
