### Paged agent lists carry the failure counts

Pages of `GET /v2/agents?limit=&cursor=` now carry what the unpaged list carries (V2-L19): each agent's
`failedRuns24h`, and the account's `failures24h` (`{ runs, agents }`) on every page. `failures24h` counts the whole
account, whatever the `prefix` or `definitionId` filter. Before this, an agent past the first 200 had no failure count
anywhere. The Hosted MCP `list_agents` and `definition_agents` tools read the same pages, so their agents gain
`failedRuns24h` too.

While the release rolls out, an account object that has not updated yet answers pages without the two fields, as
before. Read that as unknown, not as no failures.

Each page now also reads the account's failed runs of the last 24 hours, the same read the unpaged list makes (two rows
read per failure, through the existing index on the failure time). It writes nothing.
