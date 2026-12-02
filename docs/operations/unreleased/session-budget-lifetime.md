### Managed Agents session budgets count every turn, and turns queued behind others

A session `budget` is cumulative, and each turn (a `user.message` or a `user.define_outcome`) runs with what is left.
What is left used to be worked out from the session's 64 newest finished turns, when the turn was queued (#1439). A
session past 64 turns could therefore spend past its budget, and two turns queued before either had spent could each
get the same last dollar. Now the remainder counts every earlier turn of the session, and is worked out again when a
queued turn starts. A turn that starts with nothing left fails with `spend_limit_exceeded` (`stop_reason:
budget_reached`) before any model call. The model call in flight when a turn reaches the budget still finishes and is
billed, so a session can end slightly over its budget, by at most one call.

Turns of a budgeted session write one more row update when they start (their spend limit, so a turn recovered after a
restart keeps it). Turns without a budget write nothing more.
