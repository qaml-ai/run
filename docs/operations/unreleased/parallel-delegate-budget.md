# Parallel delegates no longer fail with a $0 spend limit (#1511)

Parallel `delegate` (and `spawn_agent`) calls failed with `spend_limit_exceeded`, "Run spend limit exceeded
($0.000000 >= $0.000000)": the first child reserved all of the parent's remaining budget, so every sibling started
while it ran was handed a $0 limit and failed before calling its model.

- A parent holds nothing back for children in flight. Each child starts capped at its own (or its definition's) limit
  and at what the parent has left after real spend: its own usage plus settled child spend.
- Concurrent children may together overshoot the parent's limit. That is accepted: the parent still stops at its next
  model call once real spend reaches its limit.
- Runaway backstop: once the parent's real spend reaches 2x its limit, its children still in flight are aborted.
- A parent with nothing left of its limit refuses to start a child, with its limit and spend in the message, instead of
  starting one with a $0 limit.
- Reservations an older version persisted with a run's progress still load, and no longer count against any budget.
