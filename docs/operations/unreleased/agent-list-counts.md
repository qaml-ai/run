### The agent list counts waiting and failed agents across the account

The unpaged `GET /v2/agents` now returns `counts: { total, needsInput, latestFailed }` (V2-L26, #1405). The counts
cover every agent in the account, not only the 200 the list holds: `needsInput` is agents whose latest run waits for an
answer, `latestFailed` agents whose latest run failed and that aren't running again. In the console's **Sessions**
list, they are **Waiting for an answer** and **Latest run failed**. Channel test agents
(`ch_<channel>_console-test_<hash>`) are left out, as the console's lists
leave them out. Pages (`?limit=` or `?cursor=`) don't carry `counts`.

While the release rolls out, an account object that has not updated yet answers without `counts`. Read that as
unknown, not 0.

Each unpaged list now reads the agent directory once more, about one row per agent (a 10,000-agent account reads
about 30,000 rows per list instead of 20,000). It writes nothing, and runs write nothing more.
