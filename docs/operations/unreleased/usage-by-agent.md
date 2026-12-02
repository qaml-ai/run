### Spend by agent

`GET /v2/usage?by=agent` now says which agents spent (V2-L13). It returns the top agents by spend, each with its
models, calls, tokens and running time. The rest are summed in one row. Spend with no agent is reported separately:
one-off runs, decisions, images and transcriptions. `&agent=<name or id>` returns one agent's daily rows,
a deleted agent's included. Without these options the response is exactly as before.

Spend is split by agent from the day this release reaches an account (`attributedSince`); earlier spend is not split
and counts as not tied to an agent. There is no backfill.

In the console, Usage opens on By agent:

- the five agents that spent most, with model calls, tokens, share of spend and spend, each linking to its page;
- "Show all" for the rest;
- a "Not tied to an agent" row;
- a line that says from which day spend is split by agent, so no agent reads $0 for the days before.

Export CSV follows the tab.
