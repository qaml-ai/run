# Quickstart: a coding agent with a GitHub repository

A coding agent that clones your repository, fixes a bug and opens a pull request. It uses camelRun's Claude Managed
Agents API with the official Anthropic SDK (see [Migrating from Claude Managed Agents](migrate-from-claude-managed-agents.md)).
The GitHub token never enters the agent's sandbox.

## 1. A GitHub token

Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) (or a GitHub App
installation token) for **only the one repository**, with:

- **Contents: Read and write** (clone, push a branch)
- **Pull requests: Read and write** (open the PR)

Metadata: Read-only is added automatically. Nothing else is needed.

## 2. Environment, agent, session

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ baseURL: "https://run.camelai.com/anthropic", apiKey: process.env.CAMELRUN_API_KEY });

const env = await client.beta.environments.create({ name: "coding" });
const agent = await client.beta.agents.create({
  name: "Coder",
  model: "azure/gpt-6-luna", // covered by the $1 starter credit; other models (e.g. azure/gpt-6.2-sol, claude-…) need added balance or BYOK
  system: "You are a careful software engineer. Work on a new branch, run the tests, and open a pull request.",
  tools: [{ type: "agent_toolset_20260401" }],
});

const session = await client.beta.sessions.create({
  agent: agent.id,
  environment_id: env.id,
  resources: [
    {
      type: "github_repository",
      url: "https://github.com/acme/app", // no .git suffix
      authorization_token: process.env.GITHUB_TOKEN!,
      checkout: { type: "branch", name: "main" }, // optional; default branch otherwise
      // mount_path: "/workspace/app" is the default
    },
  ],
});

const stream = await client.beta.sessions.events.stream(session.id);
await client.beta.sessions.events.send(session.id, {
  events: [{ type: "user.message", content: [{ type: "text", text: "Fix the bug in issue #42 and open a PR." }] }],
});
for await (const event of stream) {
  if (event.type === "agent.message") console.log(event.content);
  if (event.type === "session.error") console.error(event.error); // e.g. repository_authentication_error
  if (event.type === "session.status_idle") break;
}
```

The repository is cloned into `/workspace/app` before the first turn runs. Inside the sandbox the agent can use plain
`git commit`, `git push` and `gh pr create`:

- Each clone has a default commit identity (`camelRun Agent <agent@users.noreply.run.camelai.com>`) in its own
  `.git/config`, set only when none is configured. To commit as someone else, tell the agent (in its system prompt)
  to run `git config user.name …` and `git config user.email …` **inside the clone**. `--global` doesn't work here,
  because the clone's local value takes precedence over it.
- `GH_TOKEN` and `GITHUB_TOKEN` are set for `gh`, curl and GitHub SDKs. With several repositories they belong to the
  first one in `resources` that has an `authorization_token`; for another, use its clone's credentials
  (`git credential fill`) or `$CMA_GITHUB_TOKEN_<resource id suffix>`. A vault `environment_variable` credential
  named `GH_TOKEN` or `GITHUB_TOKEN` takes precedence over the repository's.

A `limited` environment must allow `github.com` and `api.github.com` in `allowed_hosts`.

## Native /v2 agents

The same repositories, on a durable `/v2` agent: `githubRepos` on `PUT /v2/agents/:key` (one implementation with the
sessions above, so the token handling, default identity and `GH_TOKEN` are the same).

```bash
curl -X PUT "$CAMELRUN_URL/v2/agents/fix-bot" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "model": "camelrun/default",
    "builtins": ["files", "bash"],
    "instructions": "You fix bugs. Work on a new branch, commit, push it, and open a pull request.",
    "githubRepos": [{ "url": "https://github.com/acme/app", "token": "'"$GITHUB_TOKEN"'" }]
  }'
# ("camelrun/default" resolves to azure/gpt-6-luna unless overridden in account settings.)

curl -X POST "$CAMELRUN_URL/v2/agents/fix-bot/runs" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "prompt": "The README has a broken install link; fix it and open a PR.", "wait": true }'
```

Each run clones what is not cloned yet, after `run_started`; a failed clone is a `run_warning` (`github_clone_failed`)
and the run goes on. Saving again with the same `url` and `mountPath` keeps the repository; a new `token` rotates it,
`token: null` clears it, `"githubRepos": null` detaches it. Definitions and channels can't hold `githubRepos`, and a
fork doesn't copy it. Reference: `githubRepos` in [the v2 API](../../v2/docs/API_V2.md).

### A stored credential as the token

Instead of a `token` in every agent, store the token once as a [proxied credential](proxied-credentials.md) and name
it with `credential`. The repository then follows the credential: rotating it reaches the next `git push`, deleting it
stops it.

```bash
curl -X PUT "$CAMELRUN_URL/v2/credentials/github-acme-app" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "value": "'"$GITHUB_TOKEN"'", "envName": "GITHUB_PAT", "allowedHosts": ["github.com", "api.github.com"] }'

curl -X PUT "$CAMELRUN_URL/v2/agents/fix-bot" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "githubRepos": [{ "url": "https://github.com/acme/app", "credential": "github-acme-app" }] }'
```

- The credential's `allowedHosts` must include `github.com`. Only `github.com` and `api.github.com` get the token, in
  the `Authorization` header, as with `token`.
- A tenant API key needs `credential:read` or `credential:write` to use a stored GitHub token. On Hosted MCP,
  the connected app needs a team admin's OAuth grant to use an existing GitHub credential by name.
- `token` and `credential` together are refused, and so is a key that looks like a GitHub token (without echoing
  it). An unknown key is `404 github_credential_not_found`, with the command to store it. `credential: null` clears it.

## From a local coding agent (Hosted MCP)

Claude Code, Codex or OpenCode, connected to camelRun's [Hosted MCP server](../../v2/docs/API_V2.md), can hand a
repository task to the cloud and either open a pull request (`mode: "pr"`, default) or get local commits back as a
patch without pushing (`mode: "patch"`). Nothing runs on your laptop once the task starts.

### Patch-only mode (no push, no token for public repos)

Pass `mode: "patch"` when you do not want a pull request or push access:

```
delegate_task { repo: "acme/public-app", task: "Fix issue #42 ...", mode: "patch", budgetUsd: 1 }
-> { taskId: "run:patch-acme--public-app:run_…", agentKey: "patch-acme--public-app", runId: "run_…",
     status: "running", mode: "patch", branch: "camelrun/fix-issue-42-…", budgetUsd: 1 }
```

- **No token for public repos**: camelRun probes anonymous clone access; public repositories clone with no stored
  credential (`GH_TOKEN`, `GITHUB_TOKEN`, and `CMA_GITHUB_TOKEN_*` are absent from the sandbox). Private repositories in
  `mode: "patch"` use a stored credential (`credential`, or `github-<owner>-<repo>`, `github-<owner>`, `github`) only for
  read-only git clone/fetch (`git-upload-pack`): pushing (`git-receive-pack`) and `api.github.com` requests are blocked
  at the egress gateway, and `GH_TOKEN`/`GITHUB_TOKEN` are never set.
- **Push disabled in the clone**: `remote.origin.pushurl` is set to `disabled://push-disabled`, so `git push` fails
  locally. The agent (`camelrun/coder-patch` preset) runs tests, commits on `camelrun/<task>`, and answers
  `{ branch, head, base, summary, testsPassed }` (no `prUrl`).
- **Retrieve the changes**: poll `task_status { taskId, cursor }` until settled, then call
  `task_artifacts { taskId, kind: "patch" }` (for `git am`) or `task_artifacts { taskId }` (`kind: "diff"`, for
  `git apply`).
- **REST**: `POST /v2/coding-tasks` accepts the same fields (`mode: "pr" | "patch"`).

### Pull-request mode (default)

1. **Store the token yourself**, as above: a fine-grained PAT for the one repository (Contents and Pull requests:
   Read and write), as the credential `github-<owner>-<repo>` (or `github-<owner>` for an organization, or `github`
   for every repository). Use **Integrations → Credentials** in the console, the API or a trusted client with
   [OAuth credential write access](mcp-server.md#credentials-and-vaults) and secure input. **Never paste a token
   into chat.** The coding tools accept only the stored key.
2. **Ask the local agent**, for example: "Use camelrun to fix issue #42 in acme/app in the cloud, budget $1." It calls

   ```
   delegate_task { repo: "acme/app", task: "Fix issue #42 ...", budgetUsd: 1 }
   -> { taskId: "run:coder-acme--app:run_…", agentKey: "coder-acme--app", runId: "run_…",
        status: "running", mode: "pr", branch: "camelrun/fix-issue-42-…", credential: "github-acme-app", budgetUsd: 1 }
   ```

3. **Check later**: `task_status { taskId, cursor }` (or `get_run`) until it is `completed`; its `output` is
   `{ prUrl, branch, summary, testsPassed }`. `task_artifacts { taskId }` returns the diff
   (`git diff <default branch>...<branch>` from the agent's clone): `filesChanged`, one page of the diff (48 KB by
   default, `maxBytes` up to 200 KB; while `truncated`, call again with `offset: nextOffset`), and the base and head
   commits; `kind: "patch"` gives the branch's commits as a `git format-patch` mbox. Locally:
   `git fetch origin && git checkout <branch>`.

The run's `filesChangedCount` counts distinct paths written in the sandbox (`filesChangedSource: "sandbox_writes"`).
It includes Git metadata, caches and edits later reverted. For the number of files in the Git diff, use
`filesCount` on the first page of `task_artifacts`.

### Getting changes back from any run, without a push

`task_artifacts` (and `GET /v2/agents/:key/runs/:runId/artifacts`) work for any run of an agent with a git working copy,
not only `delegate_task`: give the agent the repository with `githubRepos` (a public repository needs no credential;
it is cloned read-only) or let it clone one under `/workspace`, send it the work with `send_message`, then:

```
task_artifacts { taskId: "run:<agentKey>:<runId>", kind: "patch" }   # the commits, for `git am`
task_artifacts { taskId: "run:<agentKey>:<runId>" }                  # kind "diff": commits + uncommitted files, for `git apply`
```

Each reply holds one page (48 KB by default, sized to stay under MCP clients' tool-output limits once JSON-escaped):
while `truncated` is true, call again with `offset: nextOffset` and append; the pages join to exactly the whole patch.
`filesChanged` lists up to 200 files and leaves out `node_modules`, package-manager stores and caches (counted in
`noiseFilesExcluded`). A patch with no commits says how many uncommitted changes there are; ask for `kind: "diff"` or
have the agent commit. An agent with no git working copy answers `no_git_workspace`, which says how to give it one.

What `delegate_task` does:

- **One agent per repository and mode**: `coder-<owner>--<repo>` in `mode: "pr"` (`camelrun/coder` preset,
  `{ prUrl, branch, summary, testsPassed }`), and `patch-<owner>--<repo>` in `mode: "patch"` (`camelrun/coder-patch`
  preset, `{ branch, head, base, summary, testsPassed }`, read-only clone). Separate agent keys ensure PR tasks' write
  credentials and patch tasks' push-disabled clones never interfere with each other; within each mode the clone
  persists across tasks and tasks run one after another.
- **Model**: `azure/gpt-6.2-sol` unless `model` names another (see `list_models`), or `azure/gpt-6-luna` on starter-credit-only accounts when `model` is omitted (the $1 starter credit covers only `azure/gpt-6-luna`; other models need added balance or BYOK).
- **Budget**: `budgetUsd` (default $1, at most $25) is the task's (its run's) spend limit.
- **Shared agent, unchanged by retries**: the repository's agent is reconfigured only when its model or credential
  differs, and never while another task runs on it (`409 agent_busy`: retry once it finishes, or leave `model` and
  `credential` as they are to queue behind it). `Acme/App` and `acme/app` are the same repository and agent.
- **Credential**: `credential`, or the first of `github-<owner>-<repo>`, `github-<owner>`, `github` that exists; the
  result names the one used. Omitted in `mode: "patch"` for a public repo. If missing when required, the task is refused
  before anything starts (`404 github_credential_not_found`). Store the credential and retry, or use
  `mode: "patch"` for a public repository.
- **Waiting**: `waitSeconds` (0 to 45, default 0) waits for the task inside the call; it keeps running either way.
  `requestId` makes a retry return the same task and branch (`retried: true`), changing nothing.
- **Notification**: `notify: { webhook }` POSTs one signed `task.completed`, `task.failed`, `task.cancelled` (or
  `task.input_required`) event to that URL; see [swarms-from-mcp.md](swarms-from-mcp.md#completion-notifications).
  `task_cancel { taskId }` stops the task; [fan_out](swarms-from-mcp.md) runs many workers in parallel.

`upsert_agent` and `start_agent` take `githubRepos` (with `credential`, never `token`, and optional `readOnly: true`),
`sandbox` and `network` too, for agents you configure yourself.

## How the token stays out of the VM

The token is sealed (encrypted) when the session is created and is never returned by the API or written to the
sandbox, its workspace, events or logs. The sandbox holds only a random placeholder (`camelrun_ph_…`) in
`CMA_GITHUB_TOKEN_<id>`, `GH_TOKEN` and `GITHUB_TOKEN`. Each clone's credential helper hands that placeholder to git.
Every HTTPS request from the sandbox goes through camelRun's egress gateway. The gateway swaps the placeholder for the
real token **only** in the `Authorization` header of requests to `github.com` and `api.github.com`. That covers
git's `Authorization: Basic` and gh's `Authorization: token …`. Other headers, other hosts, plain HTTP and request
bodies get the useless placeholder. GitHub echoes some request headers back in its responses, so substituting
anywhere else could leak the token.
If the agent prints or leaks its environment, nothing secret is exposed.

## Rotation and revocation

```ts
await client.beta.sessions.resources.update(resourceId, { session_id: session.id, authorization_token: newToken });
```

The gateway reads the token on every request, so the next `git push` or `gh` call uses the new token, in the same
running sandbox. `client.beta.sessions.resources.delete(resourceId, { session_id })` deletes the token at once (the
clone stays); archiving or deleting the session deletes its tokens too. Revoking the PAT on GitHub works as usual.

More: [GitHub repositories](../../v2/docs/compat/anthropic-managed-agents.md#github-repositories) in the compatibility
reference.
