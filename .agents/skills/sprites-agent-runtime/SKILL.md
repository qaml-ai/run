---
name: sprites-agent-runtime
description: Run agent-runtime (camelRun v2) tests, typecheck, builds and other heavy work on a throwaway Fly.io sprite with `sprite-run` instead of this machine; fan out one job per sprite.
---

# agent-runtime on throwaway sprites

Heavy work never runs on the machine you edit on: test files that start workerd or camelfsd, the suite, typecheck,
builds, `npm ci`. `sprite-run` (the global `sprites` skill; `sprite-run --help`) creates a fresh sprite, sends the tree,
runs the command and destroys the sprite. The old pool door `scripts/sprite-test` was removed with v1.

Run from `v2/`; a fresh sprite needs the install and the camelfsd build:

```sh
SETUP='npm ci --silent && (cd camelfsd && go build -o bin/camelfsd ./cmd/camelfsd)'
sprite-run --setup "$SETUP" -- npm run typecheck
sprite-run --setup "$SETUP" -- node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/e2e.test.ts
sprite-run --dirty --setup "$SETUP" -- node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/alarm-jobs.test.ts
```

- `--dirty` sends your uncommitted working tree; otherwise the committed tree at `--ref` (default HEAD) is tested.
- The whole suite: fan out several sprites, each running a slice of `tests/*.test.ts` one file at a time (many files
  in one process can stall), e.g. `ls tests/*.test.ts | split -n r/6` and one `sprite-run` per slice in the background.
- `npm run test:go` (camelfsd) and `npm run build:worker` run the same way.
- Finish with `sprite-run --reap` to remove any sprite a killed run left behind.
