### Runs report how fast they got going

A run's `usage` now has `firstToolMs` and `firstTokenMs`. These are the ms from the run's start to the first tool call
it started and to the first model output (text, thinking or a tool call). It also has `vmBootSource`, which says how
its first command got a VM:

- `image`: a fresh boot from the camelFS image;
- `snapshot`: a fresh boot from its sandbox environment's snapshot;
- `warm`: a VM that was already running;
- `unknown`: a backend that does not report it.

These sit next to `vmBootMs` and `environmentWaitMs`. A field is absent when the run never got there: no tool call, no
output or no command. The times come from the runtime's progress updates, so they are accurate to about 250 ms. While
the release rolls out, an agent that has not updated yet answers without them.

The same numbers, with the sandbox size, go to Analytics Engine on every run. The ops `speed` report and the `health`
report show p50, p90 and p99 over 1 h, 24 h and 7 d, split by boot source and sandbox size. An hourly alert fires when
the p90 time to first tool goes over 20 s. The canary times a fresh agent from create to first command. See
`v2/docs/MONITORING.md` (Speed).
