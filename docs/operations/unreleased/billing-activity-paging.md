### Billing activity pages, and usage says which agent spent

`GET /v2/billing` now pages through the whole credit ledger (V2-L18). It used to return the latest 50 entries with no
sign there were more. `?limit=` (1 to 200, default 50) sets the page size, and the response carries `nextCursor`:
pass it back as `?cursor=` for the next page, until it is `null`. Entries are newest first, in the order they were
recorded, and entries added while you page show up on a fresh first page, never twice or out of place in a later one.
The Hosted MCP tool `get_billing` takes the same `limit` and `cursor`, and the TypeScript SDK's `billing.get()` takes
`{ limit, cursor }`.

Usage entries charged to an agent now carry `agentId` and `agentKey`: model calls, workflow VMs, web searches,
browser time, compaction, dreaming and voice calls. `agentKey` is `null` once the agent is deleted.
Entries with no agent (one-off runs, decisions, media, a charge an operator settled by hand, and credit added or
refunded) have neither field. This reads what the ledger
already records, so it covers past entries too.

Each page now reads only its own entries from the ledger. Before, every billing view read and sorted the whole
ledger, which gains an entry per charged model call and is never pruned. Reading a page writes nothing new, and
nothing changes in how charges are recorded.

While a release rolls out, an account still on older code answers the first page as before, without `nextCursor` or
agent fields, and answers a `cursor` with `503 billing_paging_unavailable` for up to a day.
