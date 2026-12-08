# Native environments: public agent benchmarks inside camelRun's own sandbox

Bench tooling only: nothing here is runtime code. It runs Harbor-format tasks (Terminal-Bench 4.1) with
camelRun's own sandbox (`bash` builtin, Cloudflare Containers, camelFS) instead of each task's Docker image.

Compare `../terminal-bench` (PR #1714): there the model's only tool is a `shell` relayed to the task's local Docker
container. Here the task's environment is rebuilt as a camelRun **sandbox environment**, the agent uses camelRun's
`bash`, and the official `tests/test.sh` runs in the same sandbox afterwards.

## Pieces

- Core (`v2/worker/src/lib/sandbox-dockerfile.ts`, `v2/scripts/dockerfile-to-sandbox.ts`): Dockerfile -> `sandbox`
  (`packages.system|pip|npm`, `setup`, `env`) plus a list of what cannot map. Useful to any customer.
- `camelrun_native/bridge.py`: the thin adapter. Plans one task (both Dockerfiles, COPY'd files, `instance type`),
  creates a repo and an agent with the environment, seeds files, runs bootstrap steps, runs the oracle or a model,
  runs the verifier, parses `/logs/verifier/reward.{txt,json}`.
- `camelrun_native/assets/cr-enter.sh`, `hook.sh`: the *layout namespace*. The sandbox user is uid 1000 with no
  root, so `/app`, `/logs`, `/tests` and `/opt/venv` cannot exist. Every bash command re-executes itself (via
  `BASH_ENV`) under `unshare -Urm` in a root made of bind mounts: uid 0, a writable `/app`. This is a client-side
  stand-in for a core feature (see the report).
- `scripts/survey.py` classifies tasks A/B/C; `scripts/oracle_batch.sh` and `scripts/docker_oracle.sh` run the
  oracle through the bridge and in official Docker.

## Run

```sh
export CAMELRUN_API_KEY=...            # never on a command line
python3 -m camelrun_native.run plan   tb41/tasks/music-harmony      # print the plan, no API calls
python3 -m camelrun_native.run oracle tb41/tasks/music-harmony      # no model spend, sandbox time only
python3 -m camelrun_native.run agent  tb41/tasks/music-harmony --model azure/gpt-6-luna --effort high --spend 1
```

Needs node 22 (the translator runs with `--experimental-strip-types`). Results: `$NATIVE_OUT` (default
`~/camelrun-reports/bench-native-env/jobs`).
