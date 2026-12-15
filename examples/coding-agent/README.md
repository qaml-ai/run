# A Devin-style coding agent on camelRun v2

A small Node script that gives an agent a real Linux workspace with a broken project in it, lets it read the code,
run the tests, fix the bug and re-run the tests until they pass, and then hands the patch back to **your** process
through a local tool. In real use that local tool is where you push a branch and open a PR with your own GitHub
token; the token never leaves your machine. This example writes the PR to `out/` instead and contacts no one.

```sh
cd examples/coding-agent
npm install                      # @camelai/run@^2, zero dependencies
export CAMELRUN_API_KEY=cr_live_...
node coding-agent.mjs            # --keep leaves the agent and repo in place
node snippet.mjs                 # the 25-line version
```

Node 22 or later. `CAMELRUN_MODEL` overrides the model (default `azure/gpt-6-luna`, covered by new accounts' $1 starter credit; other models need added balance or BYOK); `CAMELRUN_URL`
overrides the API (default `https://run.camelai.com`). `DEBUG_EVENTS=1` prints every raw event.

## What `coding-agent.mjs` does

1. **Workspace**: `client.repos.create()` makes a fresh camelFS repo and `client.repos.write()` commits
   [`fixture/`](fixture) into it: a `slugify()` that turns `"Hello,   World!"` into `hello----world` and a
   `node --test` suite with two failing tests.
2. **Agent**: `client.agents.upsert("x-demo-coding-<id>", { repoId, builtins: ["files", "bash"], tools: [submitPatch] })`.
   The repo is mounted at `/workspace`; `bash` runs commands in a container, `files` reads and edits files.
3. **Local tool**: `submit_patch({ title, summary })` is a `defineTool` with an `execute` function. The SDK registers
   it on the agent's WebSocket, and each call runs in this Node process. It asks the repo API for the diff since the
   seed commit (`client.repos.diff`) and the changed files (`client.repos.read`), and writes `out/PR.md` and
   `out/files/…`.
4. **Run**: `agent.stream(prompt)` prints each tool call (`→ bash: npm test`, `✗ Command exited with code 1`, …) and
   the model's text, then the run record's `status`, `filesChanged` and `usage`, and timings measured with
   `performance.now()` from just before the run request: first event, first `bash` call, first text token, total.
   It exits non-zero unless the run completed, the last `npm test` the agent ran passed and `submit_patch` was called.
5. **Clean up**: deletes the agent and the repo (skip with `--keep`).

Sample output (a real run against production):

```text
repo repo_… seeded at … (package.json, src/slugify.js, test/slugify.test.js)

→ bash: ls -la && find . -maxdepth 2 -type f | sort | head -100 && npm test
  ✗ Command exited with code 1
→ read: {"path":"src/slugify.js"}
  ✓
→ edit: {"path":"src/slugify.js","edits":[{"oldText":".replace(/[^a-z0-9]/g, \"-\")\n    .replace(/^-|-$/g, …
  ✓
→ bash: npm test
  ✓
→ submit_patch: {"title":"Collapse slug separators consistently","summary":"Updated slugify to replace runs of non-a…
[local] submit_patch: wrote out/PR.md (src/slugify.js)
  ✓
…
```

## Measured (production, 2026-12-07)

Five runs of `coding-agent.mjs` against https://run.camelai.com with `openrouter/openai/gpt-6-luna`. All five passed:
the run completed, the agent's last `npm test` passed, and `submit_patch` ran locally. Timings are client-side,
`performance.now()` from just before the run request.

| | median | range |
| --- | --- | --- |
| total wall time | 27.2 s | 17.1–74.4 s |
| first event | 0.61 s | 0.36–0.65 s |
| first `bash` call started | 2.5 s | 2.3–3.0 s |
| first text token | 27.0 s | 17.0–74.2 s |
| tool calls (bash, read, edit, submit_patch, …) | 6 | 5–8 |
| tokens in / out | 33,359 / 377 | 22,926–48,917 / 322–688 |
| `usage.costUsd` | $0.0016 | $0.0013–$0.0023 |
| container boot (`usage.vmBootMs`) | 1.4 s | 1.0–55.8 s |

The model works silently and writes its text only at the end, so "first text token" is close to the total. The slow
74 s run spent 55.8 s waiting for its container to boot.

## Things to know

- **The model drives tools from code.** With built-in tools on, the model usually calls them from a short `codemode`
  script (`tools.bash({ command: "npm test" })`), so the stream shows a `codemode` call with the real calls nested
  under it (`parentCallId`). The script prints the nested calls and skips the wrapper.
- **Return `{ content: [...] }` from a local tool.** As of 2026-12-07, a local tool that returns a plain object or a
  string fails when the model calls it from `codemode` (`Tool submit_patch returned structuredOutput but declares no
  structuredOutputSchema`); the `{ content: [{ type: "text", text }] }` shape works both ways. Called directly (not
  from codemode), all three shapes work.
- **A local tool runs only while your process is connected**, and a call waits for it at most 5 minutes. For runs
  started by schedules or other clients, use a webhook tool (`url`).
- **Commands**: a `bash` command times out after 60 seconds unless the call asks for longer (at most 1,170 seconds).
- **The container is temporary.** It starts on the first command. The default idle timeout after the last command
  is 60 seconds for new and unfunded accounts or 300 seconds for funded, staff and operator accounts.
  Set `sandbox.idleTimeoutSeconds` to override this (60–540 seconds at the default size, less at larger sizes). Only
  `/workspace` persists (it is the repo, and a command's changes to it are committed to the branch); processes and
  `/tmp` do not. The first command of a run can wait for a container to boot: in our runs that was 1 to 56 seconds.
- **No GitHub integration in v2.** GitHub Apps were a v1 feature and are not in v2, so the PR step belongs in your own
  code (this local tool, or a webhook tool) with your own credentials.
- **Network**: this example sets no `network` policy. `network: { allowedHosts, packageManagers }` on the agent limits
  the container's egress to the hosts you list ([API reference](../../v2/docs/API_V2.md)).
- **Cost and keys**: runs are billed to your account; the script prints the run's `usage.costUsd`.
  Your `CAMELRUN_API_KEY` controls every agent in the account: keep it on your server.
