### Sandbox: package manager caches are no longer committed to the workspace

`HOME` in a writable workspace is the workspace itself, so pip's `~/.cache/pip` and npm's `~/.npm` were written into
it and committed after every command that touched them. On production on 2026-12-04, `npm install express lodash
typescript` ran for 20.2 s, and its bash call took 28.3 s: 8 s went to committing a 35 MB `~/.npm`. pip's cache for
`requests numpy pandas` was 29 MB. The caches also counted against the workspace's 512 MB writable layer and the
account's storage.

- Every VM's shell now has `XDG_CACHE_HOME` (used by pip, uv, Go's build cache and most other tools) and
  `npm_config_cache` set to a scratch directory beside the workspace, on the container's disk. It is never committed
  and goes away with the VM.
- An environment's `env` or the agent's own variables still win, so an agent that wants its cache in the workspace
  can set it there.
- Caches already committed to a workspace stay there until the agent deletes them (`rm -rf ~/.cache ~/.npm`).

#### Config changes

None. The change ships in the camelFS container image (`v2/camelfsd`).
