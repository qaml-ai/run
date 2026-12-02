### One agent's spend reads only that agent's rows

`GET /v2/usage?agent=<name or id>` now reads only that agent's daily rows (V2-L17). Before, it read every agent's rows
for the days asked and kept that agent's: on an account with 1,000 agents, one agent's 30 days read about 45,000 rows.
Now it reads about two per row returned, 121 for that agent's 60 rows. The response is unchanged. The console can show
an agent's spend on every agent page view.

`?by=agent` still ranks agents by reading every agent's rows for the days. Its second read now fetches only the top
agents' rows. With more agents than `limit` it reads less (the top 100 of 1,000 agents: 103,200 rows instead of
142,000 in that step); with fewer, up to two rows more per agent. Its response is unchanged.

The index costs one written row when an agent's first charge on a model each UTC day starts its daily row, and one
when pruning removes that row after 400 days. Later charges that day write nothing more. Each account builds the index
once, the first time it wakes on this release: one written row per existing row. The table only dates from
2026-12-01: on the busiest account that is about 1,200 rows per day since then.
