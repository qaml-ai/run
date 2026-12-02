### A channel test says what the test run cost

`POST /v2/channels/:id/test` now returns `costUsd`, the test run's cost from its own run record (`usage.costUsd`, the
figure the run is billed and the run page shows). It is final when the run ended (`completed`, `failed` or
`cancelled`) and the cost so far at `input_required`. The console's Send a test message line shows it:
"Done · 1.5s · $0.0021 · Open run". No other field changes. A response from an older Worker has no `costUsd`, which
means unknown, not `$0`; the console then shows no cost.

Worker only: every AgentDO version already returns the run record with its usage, so there is no Durable Object
change. The SDK's `channels.test` result type gains `agentId` and `costUsd`.
