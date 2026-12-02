### Accounts choose a default model, and agents made without one follow it

An account can now set its default model (V2-L15): `GET` and `PATCH /v2/settings` (`{ "defaultModel": "<id>" | null }`),
and Settings › Models in the console. The id must be one the account can run; `null` follows the platform default.
`GET /v2/me` adds `accountDefaultModel` and `platformDefaultModel`, and its `defaultModel` is the one in use.

Agents made from now on without a model store `camelrun/default` and follow the account default, then the platform
default, so a change of either reaches them at their next run. Agents that already exist keep the model they stored:
nothing guesses which were "defaulted". `PATCH /v2/agents/:id/model` with `camelrun/default` makes one follow, and the
console offers "Use account default" on an agent and a confirmed switch for every agent with a model of its own (an
agent in a model key set is switched on its own page). Channel agents with no model configured follow the default too.
`POST /v2/runs` and `POST /v2/runs/text` without a model use it; `/v2/decisions` keeps its own default.

Only concrete model ids cross between the account and its agents: a run records the model it started on and keeps it
when paused, and its charge, usage rows, analytics and prefetched provider key are labelled with that id, never with
the alias. A default that stops working fails runs with their usual code; nothing falls back to another model.
`GET /v2/agents` items gain `effectiveModel` and `keyScope`, and `PUT /v2/agents/:key` returns `effectiveModel`.

A workflow `bash` step started on its own while one of the agent's runs is active is now billed on its own (its
model and funding), not to that run and its spend limit.

While a release rolls out, an account whose runtime has not updated answers `/v2/settings` with `503
settings_unavailable`, and an agent whose runtime has not updated stores the default of the moment instead of
following it.
