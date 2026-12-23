# Native environments: public agent benchmarks inside camelRun's own sandbox

Bench tooling only: nothing here is runtime code. It runs Harbor-format tasks (Terminal-Bench 4.1) in camelRun's own
sandbox (`bash` builtin, Cloudflare Containers, camelFS) instead of each task's Docker image.

Compare `../terminal-bench` (PR #1714): there the model's only tool is a `shell` relayed to the task's local Docker
container. Here the task's environment is rebuilt as a camelRun **sandbox environment**, the agent uses camelRun's
`bash`, and the official `tests/test.sh` runs in the same sandbox afterwards.

## What core does (no adapter code)

- **Dockerfile translation:** `POST /v2/sandbox/dockerfile` (#1726) turns each Dockerfile into `packages`, ordered
  `setup` steps and `env`, and lists what it cannot reproduce (`unmapped`).
- **Paths:** `sandbox.layout` provides `/app`, `/logs`, `/tests`, `/solution` and the Dockerfile's WORKDIR and COPY
  destinations as workspace-backed bind mounts, which are committed and kept between VMs. Software under `/opt`
  (`/opt/venv`, ...) gets env-backed paths, stored in the environment's snapshot. The shell starts in the task's
  WORKDIR.
- **Model trials:** the verifier is the run's own `verify` step. The reward is read from `/logs/verifier/` in the
  committed workspace.

## What the adapter still does, and why

- **Harbor task parsing:** `task.toml`, both Dockerfiles (agent image and verifier image) merged into one environment,
  instance size, and `artifacts`. The runner keeps the named size selected by CPU and memory by default.
  Pass `--custom-size` to allow higher charges when a task requests more CPU, RAM or disk than that size.
  The maximum is 8 vCPU, 24576 MiB of memory and 40000 MB of disk. Use `plan` to preview the selection.
- **Two translate calls per Dockerfile.**
  - The first call, without a layout, finds the directories the Dockerfile works in and copies to.
  - The second call, with the layout, gets the steps.
  - The build context is sent as file names with empty text. The Worker then resolves each COPY's order, ARG
    expansion and destination. The bridge ships the bytes itself: to the workspace repository for task directories
    (binary and large files, blobs up to 500 MiB), or to `files` for `/opt` and `/tmp`. `buildContext` is text-only
    and limited to 768 KiB.
- **Build steps versus runtime steps:** every sandbox VM runs its commands as root of its own user namespace
  (`v2/docs/CAMELFS_SECURITY.md` "Root users"; `workspace.rootUsers` is deprecated and the bridge does not send it,
  `--root-users`/`CAMELRUN_ROOT_USERS` are accepted and do nothing), but the environment build still runs its setup
  steps as uid 1000. So RUN steps that work on the copied task files, and steps that need root (`useradd`, `chown`,
  `update-ca-certificates`, ...), run after seeding, as root, through `wf.bash`; uv installers are skipped. Each is
  listed in the plan's `notes`. Unit tests: `python3 -m unittest discover -s tests`.
- **What the uid-1000 build cannot do runs as root after it:** steps that write a system tree (`/usr/local/bin`,
  `/etc`, `/root`, a link right under `/opt`; `system_writes`) or read what such a step left; `COPY` into a system
  tree (`/root/data`) is staged in `/workspace/.cr-sys/` and copied there. `useradd` is idempotent (both images of a
  separate-mode task add their users to one `/etc/passwd`), and a verifier-image step identical to an agent-image one
  outside the task directories (coq's 18-minute opam switch in `/home/coq`) is not run twice. Runtime steps may take
  3600 s each. Installers into root's home (rustup, elan: `ENV PATH=/root/.cargo/bin`) build with
  `HOME=/opt/cr-root-home`, linked into `/root` at runtime. A file written right under `/opt` (`gcc -o /opt/x`,
  `> /opt/x`) is such a write too, not a layout directory. `useradd -m` gets the base image's home mode
  (`-K HOME_MODE`: Debian <= 12 and Ubuntu <= 20.04 0755, later Ubuntu 0750; the sandbox's trixie makes 0700). The
  bridge's uv/pip caches in `/tmp` are removed after the build, after the runtime steps and before every verifier's
  test.sh, as an image has none; test.sh's own uv/pip use the default `~/.cache`.
- **Dockerfile shapes the translator does not model:** multi-stage builds on one base image are merged into one stage
  (`COPY --from=<stage>` becomes a copy in place); `buildContext` over 100 names is cut to what the COPYs name;
  `sandbox.files` over 768 KiB goes as one gzip tar, and 128 KiB+ COPY sources no build step reads go through the
  workspace; `COPY --from=<uv image> /uv /tmp/<name>` is the sandbox's `uv`; a clone pinned to one commit is a
  `--depth 1` fetch of it (the workspace's writable layer is 512 MiB).
- **Base-image stand-ins** besides python:<v>: `mambaorg/micromamba` (micromamba 1.5.10, root prefix `/opt/conda`),
  `mcr.microsoft.com/playwright/python` (Chromium in `/opt/ms-playwright` with its Debian libraries and fonts),
  `fedora` (`dnf install` names mapped to Debian packages; for `fedora:<n>`, `verilator` is Fedora's own RPMs of that
  release, unpacked into `/opt/cr-fedora` at build (on PATH for later build steps), linked into `/usr/bin`,
  `/usr/share` and `/usr/share/pkgconfig` at runtime, because Debian's version behaves differently; `fedora:latest`
  and the RHEL family keep Debian's). Ubuntu-based images
  get Ubuntu's fontconfig default, subpixel rgb (Debian's is none; Chromium text rendering follows it). The
  playwright/python image's python is its Ubuntu release's (noble: 3.12), with the image's `playwright==<v>`. A stand-in
  venv also gets the image's hoisted `pip install` requirements (`packages.pip` goes to the sandbox's own venv). `python3 -m venv` uses the base image's python3 version, and so does a `uv sync`/`uv venv` that makes an
  environment at an `/opt` env layout path without naming an interpreter (unless `UV_PYTHON`, a `.python-version` or
  the project's `requires-python` says otherwise): a venv on the wrong version cannot be recreated at a mount point.
  `vllm/vllm-openai-cpu:v<X>` is its `/opt/venv` (Python 3.12, `VIRTUAL_ENV`, first on PATH) with vLLM's own x86_64
  CPU wheel of release v<X>, checked against the SHA-256 of the release asset (pinned in `VLLM_CPU_WHEELS`, else
  read from the GitHub release), torch from the PyTorch CPU index, and the image's hoisted `pip install`s;
  `python3 -I -S` sees the stand-in venv's packages; site-packages `artifacts` go from the agent's venv to the
  verifier's.
- **`ENV PATH`, `VIRTUAL_ENV` and the other reserved names:** the API reports them as unmapped and drops them. The
  bridge reads their values at the reported lines and writes `/opt/camelrun/env/cr/env.sh`, which `BASH_ENV` sources
  once per process tree. That file is all that remains of the old layout namespace; its `cr-enter.sh`/`hook.sh` are
  gone.
- **python:<version> stand-ins:** a `python:3.11` base image's global Python becomes a uv venv on 3.11 at
  `/opt/cr-usr-local` (an env path). The agent image and the verifier image each get their own.
- **Separate-mode verifier** (`environment_mode = "separate"`). In Harbor this verifier is its own container, so
  `verifier_script` does the following in the sandbox:
  - its task directories start fresh in `/tmp/cr-verifier`; the task's `artifacts` are staged in
    `/tmp/cr-verifier-artifacts` and go in after the verifier image's runtime steps (Harbor uploads them into the built
    image: sglang's `git clone` first, then the agent's files); the staging copy is removed before test.sh;
  - `/opt` directories that both images write (`/opt/venv`) get the verifier's own copy;
  - both are bind mounts in the verifier's own `unshare -m` namespace;
  - the verifier image's ENV applies only to its own commands.
- **Every verifier** (shared-container too) runs in an `unshare -m` namespace where `/run/rewardkit` is a disk-backed
  directory (`/var/lib/camelrun/verifier-run`, removed afterwards): the VM's `/run` is a 64 MiB tmpfs, a container's
  is on its image, and rewardkit stages each Worker call in `/run/rewardkit/<uid>`. The rest of `/run` stays the VM's
  live one, with the sockets of daemons the agent started (`/run/postgresql`).
- **apt Recommends:** `assets/recommends.pl` lists the unmet Recommends of what the build installed. Docker's
  `apt-get install` takes them, but camelRun builds with `--no-install-recommends`. The bridge then rebuilds with
  them, and caches the result in `~/.cache/camelrun-native`.
- **Model runs keep the tests hidden:** Harbor uploads `tests/` only after the agent finishes. Here the verifier's
  files go into the workspace before the run as an AES-encrypted tar, and the verify step alone holds the key
  (`verify.env`).
- **Oracle runs** have no model run, so there is no run-level `verify`. `solve.sh` and the same verifier script run
  through workflow `wf.bash`, on the same layout. Commands longer than 90 s run detached and are polled, because a
  workflow step is cut at 120 s.

## Run

```sh
export CAMELRUN_API_KEY=...            # never on a command line
python3 -m camelrun_native.run plan   tb41/tasks/music-harmony      # the plan (calls only the translate endpoint)
python3 -m camelrun_native.run oracle tb41/tasks/music-harmony      # no model spend, sandbox time only
python3 -m camelrun_native.run agent  tb41/tasks/music-harmony --model azure/gpt-6-luna --effort low --spend 0.1
```

Agent mode polls the run until it is terminal or `--wall-timeout` seconds pass (default: the task's `[agent].timeout_sec`);
then it aborts the run (`POST /v2/agents/:key/abort`), waits for it to settle and records `wall_timeout: true`. SIGTERM or
SIGINT also aborts the run, writes the job JSON (`outcome: interrupted`) and deletes the agent and repo.

Results go to `$NATIVE_OUT` (default `~/camelrun-reports/bench-native-env/jobs`). `scripts/oracle_batch.sh` and
`scripts/docker_oracle.sh` run the oracle through the bridge and in official Docker; `scripts/tally_parity.py` prints
the table. `scripts/survey.py` (A/B/C classification) still uses the core translator from a v2 checkout through node.
