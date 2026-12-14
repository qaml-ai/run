# Computers

camelRun v2 has no separate "computer" resource, managed computer providers or Cloudflare Tunnel computers: those
were v1 features, retired with the v1 API on 2026-11-21. In v2 every agent has one Linux workspace, its `/workspace`,
which is the agent's camelFS repository. This page says what that workspace is; the settings are in the
[v2 API reference](../../v2/docs/API_V2.md) (`builtins`, `workspace`, `network`, `sandbox`).

## The workspace

- **Files**: `/workspace` is the agent's repository (`repoId`, branch `refs/heads/main` unless set). The `files`
  builtin reads and writes it without a container; the repo API (`/v2/repos/:repoId/...`) reads and writes the same
  files from outside.
- **Commands**: the `bash` builtin runs commands in a container (Cloudflare Containers) with the repository mounted at
  `/workspace`. A command's changes to `/workspace` are committed to the branch. `/tmp` is scratch inside the
  container and is never kept. A command times out after 60 seconds unless the call asks for longer (at most 1,170
  seconds).
- **Lifetime**: the container starts on the first command and stops when idle: 60 seconds after the last command for
  new and unfunded accounts, 300 seconds for funded accounts, or the agent's own `sandbox.idleTimeoutSeconds` (60 to
  540 seconds at the default size). The files stay in the repository; processes and `/tmp` do not. Idle time is not
  billed.
- **Code**: the `codemode` builtin runs JavaScript in a separate sandbox Worker, not in the container; with `files` its
  scripts have `fs.readFile`, `fs.writeFile` and `fs.readdir` on the workspace.

## Shaping it

- `workspace: { readOnly | readOnlyPaths }` makes all or part of `/workspace` read-only, for `bash` and every other
  write path.
- `network: { allowedHosts, packageManagers? }` limits the container's egress.
- `sandbox.services` starts long-running processes (a database, a cache) with every VM and keeps them running while it
  is up: see `sandbox.services` in the [v2 API reference](../../v2/docs/API_V2.md).
- `sandbox: { packages, setup, env, files }` builds an environment (packages and setup commands) that every container
  of the agent boots from.
- `sandbox.prewarm: "auto" | "always" | "never"` controls eager VM prewarming (default `"auto"`: prewarms on run start
  for interactive agents and on streamed `bash` tool calls, skips speculative prewarm on bulk upserts, delegated
  children, and concurrent swarm bursts).

## Which features need a VM

| Feature | Boots a VM? | Where it runs |
|---|---|---|
| Model-only (`builtins: []`) | No | Worker + `AgentDO` |
| File tools (`builtins: ["files"]`: `read`, `write`, `edit`, `delete_file`, `list_files`, `grep_files`, `repo_*`) | No | `CamelfsLineageDO` (SQLite + R2) |
| `codemode` (`builtins: ["codemode"]`, including `fs.readFile` / `fs.writeFile` / `fs.readdir`) | No (unless calling `tools.bash`) | `CodemodeSandbox` Worker isolate + `CamelfsLineageDO` |
| Workspace memory mounts (`/workspace/MEMORY.md`), skills (`/.skills`), `workspace.readOnly`, `run_files` | No | `CamelfsLineageDO` + R2 |
| Repo refs/branches (`wf.commit`, `repo_diff`, `delegate` child branches, `forkRepo`) | No | `CamelfsLineageDO` |
| `sandbox.services` alone (before any command runs) | No | Starts only when a VM boots |
| `bash`, `wf.bash`, CLI `git` commands | Yes | `CamelfsContainerDO` (Cloudflare Container) |
| Run `verify` step (`verify.command`) | Yes | `CamelfsContainerDO` |
| Managed Agents `github_repository` clone (`runWorkspaceSetup`) | Yes | `CamelfsContainerDO` |
| `sandbox.packages` / `setup` / `env` / `files` / `layout` / `dockerfile` | Yes (one-time build snapshot per spec) | Environment builder `CamelfsContainerDO` |

## Sub-agents and forks

Native delegation and new workflow and swarm workers inherit the parent's camelFS repository by default.
Each starts on its own `refs/heads/sub/<slug>` at the parent's current committed head. Use `branch: "shared"`
to write directly to the parent branch. Claude Managed Agents and OpenAI facade sessions keep this default
for delegated children so writes land on the session branch. Use `branch: "none"` to skip inheritance or
`forkRepo: true` (also `fork: true` for workflow and swarm workers) for an isolated fork
([multi-agent](multi-agent.md)). `POST /v2/agents/:idOrKey/fork` makes a new agent with a fork of the repository.
`POST /v2/repos/:repoId/fork` forks a repository on its own (pass `{ shallow: true }` to start from a single root commit at that tree with no history).
