# Full-run orchestrator (Terminal-Bench 4.1 on the native bridge)

`fullrun.py` runs one trial per (stage, task) through `camelrun_native.run agent`. It can be resumed, it has spend
guards and it adopts jobs that are still running after a restart. `report.py` builds `results.csv` and `chart.png` from
an output root. `fake_runner.py` and `test_fullrun.py` are the dry-run harness: no API calls and no key.

These files are versioned copies of `~/camelrun-reports/benchmarks/full-run/scripts/`.

## Paths: output root and bridge

- **Output root** (`--root`, or `$FULLRUN_ROOT`). This copy has **no default**, so a real run never has to guess
  where to write. The old default (FR = the parent of `scripts/`) still applies only when the file sits in that layout:
  `FR/scripts/fullrun.py`. The obvious default here, `~/camelrun-reports/benchmarks/full-run`, already holds an earlier
  luna/sol run, so writing there by default would be unsafe. `report.py --root` is required for the same reason.
- **Bridge** (`--bridge`, or `$FULLRUN_BRIDGE`). The default is
  `~/agent-runtime-worktrees/bench-native-env/examples/bench/native-env`, the checkout the luna/sol runs use. Pass
  `--bridge "$(git rev-parse --show-toplevel)/examples/bench/native-env"` to use this checkout instead. The run fails
  if the bridge has no `camelrun_native/run.py`. `fake_runner.py` imports the same bridge (fullrun passes
  `FULLRUN_BRIDGE`).

## The `muse` stage

| | |
|---|---|
| model | `openrouter/meta/muse-ember-1.1:free` |
| effort | `max` (becomes `thinkingLevel`). Override with `--efforts muse=xhigh` |
| per-task cap | **$1**. The model is free on OpenRouter, so `costUsd` is only camelRun's own run cost. In the 8-task slice that was $0.003–$0.13 per task. $1 is about 7× the worst case, so it only stops a runaway VM |
| concurrency | **2** running muse trials at most, by default. `--stage-concurrency muse=3` raises this to 3 (the hard maximum; 4 or more is rejected). The global `--concurrency` still caps the total. Muse runs alongside luna/sol without ever exceeding its own limit, and a full muse stage does not block other stages |
| 429 retry | When a run ends on a provider 429 / `rate_limited` model error and does not pass, the trial is relaunched after 60s, then 120s, then 240s (doubling, capped at 600s), up to 3 times. Example: `run.status: failed`, `run.error.code: model_error`, message `429: ...`, `providerError: rate_limited`. Tune with `--rl-retries`, `--rl-backoff-base` and `--rl-backoff-max` |

Retry details:

- Each failed attempt's JSON is kept as `jobs/muse/<task>.agent.attemptN.json`. `spent()` counts its real cost exactly
  once, and the job holds no reserve while it waits.
- The job waits in state `backoff` with `not_before` (epoch seconds), and the scheduler never launches it earlier,
  even after an orchestrator restart. `history[].rate_limited` records the error, and `rl_retries` counts the retries.
- `progress.md` logs `retry k/3 after Ns backoff, not before HH:MM:SS`, and `status.txt` lists the jobs in backoff.
- Spend guards apply to every relaunch: spent + reserved + cap must still fit `--budget-stop`.
- 429 retries do not use up the single pre-run infra retry.

Only stages with entries in `STAGE_OPTS` get these behaviours (only `muse` has one). luna, sol and astra keep the old
rules: the global concurrency only, and one retry for pre-run infra failures.

## Running only the muse stage after the luna/sol run

The muse run gets **its own output root**, `~/camelrun-reports/benchmarks/full-run-muse`. It has its own lock,
`state.json`, `jobs/` and spend total, so it cannot read, adopt, relaunch or count anything in the luna/sol root
(`full-run66`). Its `--budget-stop` therefore covers muse spend only.

```bash
# 1. wait until the luna/sol orchestrator has exited and its jobs are done
pgrep -af 'fullrun.py.*full-run66' && echo "luna/sol still running: wait"
grep -A3 '^running:' ~/camelrun-reports/benchmarks/full-run66/status.txt

# 2. launch muse in its own systemd user scope; the key is read from the eval tenant file and never printed
cd ~/agent-runtime-worktrees/bench-muse-stage/examples/bench/native-env/orchestrator
R=~/camelrun-reports/benchmarks/full-run-muse
mkdir -p "$R"
export CAMELRUN_API_KEY=$(python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/.config/camelrun-eval/v2-tenant')))['apiKey'])")
systemd-run --user --scope --collect --unit=fullrun-muse \
  setsid nohup python3 fullrun.py --stages muse --tasks all --root-users --concurrency 2 --budget-stop 20 --root "$R" \
  > "$R/fullrun.out" 2>&1 < /dev/null &
unset CAMELRUN_API_KEY

# watch / stop / report
cat "$R/status.txt"; tail -f "$R/progress.md"
python3 fullrun.py --stop-all --root "$R"           # SIGTERM the muse jobs only
uv run --with matplotlib python3 report.py --root "$R"
```

Notes on the command:

- `--tasks all` selects the same 47 runnable tasks as the luna/sol run.
- `--concurrency 2` matches the muse default. Use `--stage-concurrency muse=3` (with `--concurrency` ≥ 3) for 3.
- `--budget-stop 20` covers 47 tasks at the worst slice cost ($0.13 each, about $6), plus 429 retries, plus the
  $2 reserve for 2 running jobs at the $1 cap, with room to spare.
- `--root-users` is accepted for parity with the luna/sol run. The current bridge always plans for root-in-userns VMs.
- With `--scope`, the command keeps the shell's environment (including the key). The scope keeps it out of the shell's
  session. Without systemd, use `setsid nohup ... &` alone.

## Tests

```bash
python3 test_fullrun.py      # dry run with fake_runner.py; uses this checkout's bridge
```

The three section-6 checks (`workspace.rootUsers` in the agent payload) are expected to fail. Bridge commit
`bebebc268` made rootUsers always on and stopped sending `workspace.rootUsers`, so those expectations are out of date.
