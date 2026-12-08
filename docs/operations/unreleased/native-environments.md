### API: Dockerfile environments, sandbox path layout, and a run verify step

- `sandbox.dockerfile` (with `buildContext` and `layout`) sets an agent's environment from a Dockerfile, translated by
  the Worker; lines the sandbox does not reproduce are a `400 dockerfile_unmapped` listing them by line, unless
  `dockerfileStrict: false` (then stored as `sandbox.dockerfileUnmapped`). `POST /v2/sandbox/dockerfile` answers the
  translation with nothing stored. The translator comes from the Terminal-Bench work (#1721).
- `sandbox.layout` gives every command absolute directories (`/app`, `/logs`, `/opt/venv`) backed by the workspace
  (committed, bind-mounted), the environment's snapshot, or a per-VM empty directory. The sandbox daemon makes them once
  per VM, at mount, as root; commands pay nothing per call.
- `verify: { command, timeoutSeconds?, env?, cwd? }` on a run (or an agent's default) runs a command in the agent's
  sandbox after its turns and records `verification` (status, exit code, bounded output, duration) on the run, with a
  `run_verification` event before `run_completed`. It is no tool call and never changes the run's status.

#### Config changes

The camelFS daemon protocol moves to 9 (`layout` in `/env/install`): the Worker replaces containers of the previous
daemon, and every environment builds again once for the new image (as on any image change). Agent Durable Object
storage: `runs` gains `verify_json` and `verification_json` (an older release ignores them).
