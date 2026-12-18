### A lapsed concurrency lease cannot exceed the concurrency limit

`renewSlot` still extends an active run's lease without re-checking the limit, but a lease that expired and was
pruned is treated as a new slot claim. It now obeys the tenant's concurrency limit and FIFO queue, returning `429
concurrency_limit_exceeded` when the slot has already been reassigned instead of re-inserting a lease and pushing
`busyAgents` over `concurrencyLimit`. The run can renew again once a slot is free.

#### Config changes

No new environment variable, secret or binding.
