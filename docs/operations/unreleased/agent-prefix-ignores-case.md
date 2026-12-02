### Agent search by prefix ignores case

`GET /v2/agents?prefix=` and the Hosted MCP `list_agents` tool now match the start of an agent's key ignoring case
(V2-L27, #1406): `Support` finds `support-billing`, as the console's own filter does. The start of an agent's id still
matches too. `%`, `_` and `*` in a prefix are plain characters.

Searches read only the matching agents now, through a new index on a lowercased copy of each key, instead of the whole
agent directory twice. An account object builds that copy and its index at its first start on the new code, once: two
rows written per agent (about $0.02 for a 10,000-agent account). Creating an agent then writes one more index row;
runs write nothing more.

While the release rolls out, an account object that has not updated yet matches the key's case exactly, as before:
fewer results, never unfiltered.
