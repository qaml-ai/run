Analytics SQL now exposes `runs.title` and `runs.handoff`. Group terminal runs
by day with `WHERE handoff` to count confirmed handoffs. Older snapshots
return NULL for both columns. The v3 console accepts daily handoff filters.
