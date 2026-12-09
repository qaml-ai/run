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
  model: "azure/gpt-6.2-sol",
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

curl -X POST "$CAMELRUN_URL/v2/agents/fix-bot/runs" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "prompt": "The README has a broken install link; fix it and open a PR.", "wait": true }'
```

Each run clones what is not cloned yet, after `run_started`; a failed clone is a `run_warning` (`github_clone_failed`)
and the run goes on. Saving again with the same `url` and `mountPath` keeps the repository; a new `token` rotates it,
`token: null` clears it, `"githubRepos": null` detaches it. Definitions and channels can't hold `githubRepos`, and a
fork doesn't copy it. Reference: `githubRepos` in [the v2 API](../../v2/docs/API_V2.md).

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
