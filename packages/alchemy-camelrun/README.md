# camelRun as code with Alchemy (prototype)

**This is a prototype for comparing [Alchemy](https://alchemy.run) with the Terraform provider in
[`terraform-provider-camelrun/`](../../terraform-provider-camelrun/README.md).** It is not published, not part of the
root build, and covers seven of the Terraform provider's nine resources with fewer guarantees (see "Missing").

It manages camelRun sessions, definitions, skills, schedules, API keys, webhooks and repos as Alchemy resources, on
top of the TypeScript SDK (`@camelai/run`, `v2/sdk`), with the Terraform provider's semantics where they matter: which
changes replace and which update in place, create never adopts, destroy waits for a session's asynchronous deletion,
and secrets come back once and are kept in state.

## The same stack, side by side

[`examples/main.tf`](examples/main.tf) and [`examples/alchemy.run.ts`](examples/alchemy.run.ts) are the same three
resources: the session from the Terraform README, a schedule on it, and a read-only API key.

<table>
<tr><th>Terraform</th><th>Alchemy</th></tr>
<tr><td>

```hcl
provider "camelrun" {}

resource "camelrun_session" "support" {
  key          = "support"
  model        = "anthropic/claude-sonnet-5-5"
  instructions = "Answer support questions."
  builtins     = ["files", "web_fetch"]
}

resource "camelrun_schedule" "daily_report" {
  agent     = camelrun_session.support.id
  prompt    = "Summarize yesterday's tickets..."
  cron      = "0 9 * * 1-5"
  time_zone = "America/Chicago"
}

resource "camelrun_token" "dashboard" {
  name   = "dashboard"
  scopes = ["agent:read", "billing:read"]
}

output "dashboard_key" {
  value     = camelrun_token.dashboard.token
  sensitive = true
}
```

</td><td>

```typescript
export default Alchemy.Stack(
  "CamelRunExample",
  { providers: CamelRun.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const support = yield* CamelRun.Session("support", {
      key: "support",
      model: "anthropic/claude-sonnet-5-5",
      instructions: "Answer support questions.",
      builtins: ["files", "web_fetch"],
    });

    yield* CamelRun.Schedule("daily-report", {
      agent: support.id,
      prompt: "Summarize yesterday's tickets...",
      cron: "0 9 * * 1-5",
      timeZone: "America/Chicago",
    });

    const dashboard = yield* CamelRun.Token("dashboard", {
      name: "dashboard",
      scopes: ["agent:read", "billing:read"],
    });

    return { dashboardKey: dashboard.token }; // Redacted
  }),
);
```

</td></tr>
</table>

A secret input is a `Redacted` value, usually from the environment:

```typescript
yield* CamelRun.Session("support", {
  key: "support",
  mcpServers: [{
    name: "docs",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: yield* Config.Redacted("DOCS_MCP_AUTHORIZATION") },
  }],
});

yield* CamelRun.Webhook("events", {
  url: "https://hooks.example.com/camelrun",
  events: ["run.completed", "run.failed"],
  secret: yield* Config.Redacted("WEBHOOK_SECRET"), // a new value replaces the webhook
});
```

## Run it

Node 24.11.1 or later. From this directory:

```sh
npm install
npm run typecheck
npm test                                   # lifecycle and provider tests against an in-memory camelRun

export CAMELRUN_API_KEY=cr_live_...        # CAMELRUN_BASE_URL for a self-hosted camelRun
npx alchemy plan examples/alchemy.run.ts   # what would change
npx alchemy deploy examples/alchemy.run.ts
npx alchemy destroy examples/alchemy.run.ts
```

State goes to `.alchemy/` (git-ignored). Use a stage per environment: `--stage prod`.

## Terraform and Alchemy compared

| | Terraform (`terraform-provider-camelrun`) | Alchemy (this package) |
| --- | --- | --- |
| Language | HCL | TypeScript; resources are `yield*`ed in an Effect generator |
| Provider | Go, `terraform-plugin-framework`, its own HTTP client (`internal/client`) | TypeScript on the SDK: `src/core/*.ts` is plain async code, `src/*.ts` wraps it in Alchemy's `Resource` and `Provider.succeed` |
| Shipping it | Terraform Registry through the `qaml-ai/terraform-provider-camelrun` mirror, GPG-signed goreleaser builds | An npm package |
| State | Terraform backends (local, S3, HCP) with locking; one state per workspace | Alchemy state stores: `localState()` (`.alchemy/`), `Cloudflare.state()` (a Worker and Durable Object in our account), AWS, Postgres; one state per stack and stage |
| Secrets you pass in | Write-only `_wo` attributes (Terraform 1.11): never in state or plan, so a change needs a `_wo_version` bump | `Redacted` props: masked in plans and logs, compared on every plan (a new webhook secret replaces it with no version counter), but **stored in state**, in plain text unless the store has a `StateEncryption` layer (`passphraseEncryption()`, `AWS.stateEncryption()`) |
| Secrets you get back | `sensitive` attributes (`agent_token`, `token`), in state in plain text | `Redacted` attributes, in state, encrypted with the same layer |
| Plan | `terraform plan` refreshes every resource from the API, then diffs | `alchemy plan` diffs the new props against the props in state, with no API reads; `alchemy drift` re-reads (each provider's `read`) |
| Replace vs update | Schema plan modifiers (`RequiresReplace`) plus `ModifyPlan` | A `diff` function that returns `{ action: "replace" }`; one `reconcile` does create and update |
| Defaults and no-drift | `ModifyPlan` normalises what the API fills in so a plan after apply is empty | Not needed for `plan` (props are compared with props); `drift` would need the same normalisation in `read` |
| Import | `terraform import` / `import {}` blocks | `read` finds the resource; one we have no state for is `Unowned`, so a deploy fails until it runs with `--adopt` |
| Renaming a resource in code | `moved { from = ..., to = ... }` | `.pipe(Alchemy.renamedFrom("old-id"))` on the resource |
| Renaming a resource type | A `moved` block per address in every workspace, and a state upgrader | `Resource<Session>("CamelRun.Session", { aliases: ["CamelRun.Agent"] })`: old rows resolve to the new type and are rewritten on their next write. Users only rename the call |
| Environments | Workspaces or one directory per environment | Stages built in (`--stage pr-42`), and `Resource.ref` to read another stage |
| Next to other infra | Any Terraform provider | Any Alchemy provider, in the same program: the Worker that calls the session and the session itself in one plan |
| Tests | Acceptance tests against a local Worker in workerd (`TF_ACC=1`) | `node --test` against an in-memory API here; Alchemy's `test.provider` runs the real engine with in-memory state |
| Maturity | Terraform is stable; this provider is published | Alchemy 2 is in beta (`2.0.0-beta.88`, Effect 4); its provider and diff types gained fields between that release and `main` |

### The v3 rename

Terraform needs two releases: the minor one adds `camelrun_session` and every workspace applies `moved` blocks from
`camelrun_agent`; the major one makes `camelrun_agent` the v3 agent, with a state upgrader that refuses unmigrated state.

In Alchemy the type name is a string in the library, and state rows carry it. This package names the type
`CamelRun.Session` from the start, so the v3 agent can be `CamelRun.Agent` with no history and no migration. Had it
shipped `CamelRun.Agent` for sessions, the rename would be one alias (`aliases: ["CamelRun.Agent"]` on
`CamelRun.Session`) and no user work. Reusing `CamelRun.Agent` for the v3 agent would still take two releases, because
the name can't be an alias and a type at once, and a stage that never deployed in between would still hold rows of the
old meaning; the v3 provider would have to refuse a row whose id is an `agt_` session id. `Alchemy.renamedFrom` does
not help across types: it only moves a row between logical ids of the same type.

## How each resource behaves

| Resource | API | Replaced by | In place |
| --- | --- | --- | --- |
| `CamelRun.Session` | `PUT /v2/agents/:key` (`If-None-Match: *` on create), `DELETE` then polls `GET /v2/agents/:id/deletion` (15 minutes) | `key` | everything else; a field left out of a session without a `definition` goes back to the API's default |
| `CamelRun.Definition` | `PUT /v2/definitions/:slug` (`If-None-Match: *` on create) | `slug` | everything else (the PUT replaces the definition) |
| `CamelRun.Skill` | `PUT /v2/skills/:slug` | `slug` | markdown, files, name, description, tags |
| `CamelRun.Schedule` | `POST /v2/agents/:id/schedules` (upsert by id) | `agent`, a configured `scheduleId` | prompt, cron, timeZone, intervalSeconds, runAt, enabled |
| `CamelRun.Token` | `POST /v2/tokens`; the secret only in that answer | `name`, `scopes` | nothing (the API has no update) |
| `CamelRun.Webhook` | `POST`, `PATCH`, `DELETE /v2/webhooks` | `secret` | url, events, enabled |
| `CamelRun.Repo` | `POST /v2/repos` | `name` (the API can't rename) | nothing |

## Missing, compared with the Go provider

- `camelrun_channel` and `camelrun_provider_key`, and the data sources (account, session, agents, model, models). The
  data sources would be each resource's `lookup`.
- Retries: the Go client retries `429` and `503` with `Retry-After`; the SDK does not, so neither does this.
- Write-only secrets: here every secret is in state (see the table). Encrypting state is up to the stack.
- Drift: `read` returns identity fields (id, key, slug, version), so `alchemy drift` finds deleted resources, not
  changed fields. The Go provider's normalisation (sorted hosts, JSON compared by value, masked URL parts) would have to
  move into `read` first.
- `list` (for `alchemy unsafe nuke`) is not implemented; every provider returns none.
- Plan-time validation of enums (instance types, search providers); the API's 400 is the check.
- Definitions are read from the list: the SDK has no `GET /v2/definitions/:slug`. Schedules are reached through an
  agent handle, so each schedule call reads the agent first.
- API keys and webhooks can't be adopted by id the way `terraform import` takes them.

## Tradeoffs

For Alchemy:

- One language with the apps that call camelRun, and the infrastructure next to it: a Worker, a queue and the session
  it talks to in one program and one plan.
- The provider is small and ordinary TypeScript on the SDK we already ship, with no registry, mirror or signing key.
  About 600 lines for the lifecycle of seven resources, against about 2,200 lines of Go for the same resources (not
  like for like: the Go provider also normalises for drift, and validates and retries).
- Secrets are values, not a write-only side channel: no `_wo_version` to bump, and a changed secret shows in the plan.
- A type rename is an alias in the library instead of `moved` blocks in every customer workspace.
- Stages per developer and per PR come built in.

Against it:

- Alchemy 2 is a beta on Effect 4. Its provider and diff types were still gaining fields between beta.88 (Dec 3) and
  `main`, so we would track a moving API, and users have to read Effect generators (`yield*`, `Effect.fn`, layers).
- Secrets live in state. Terraform's write-only attributes are the stronger guarantee, and here it depends on each
  stack adding a `StateEncryption` layer.
- `plan` doesn't look at camelRun: a change made in the console is invisible until `alchemy drift`. Terraform's
  refresh catches it on every plan.
- The people who run infrastructure as code for a company mostly run Terraform, and the provider is already on the
  Registry. A second provider is a second thing to keep in step with the API.
