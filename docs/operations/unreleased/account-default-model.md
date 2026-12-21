### Accounts choose a default model, and agents made without one follow it

An account can now set its default model (V2-L15): `GET` and `PATCH /v2/settings` (`{ "defaultModel": "<id>" | null }`),
and Models in the console. The id must be one the account can run; `null` follows the platform default.
`GET /v2/me` adds `accountDefaultModel` and `platformDefaultModel`, and its `defaultModel` is the one in use.

Agents made from now on without a model store `camelrun/default` and follow the account default, then the platform
default, so a change of either reaches them at their next run. Agents that already exist keep the model they stored:
nothing guesses which were "defaulted". `PATCH /v2/agents/:id/model` with `camelrun/default` makes one follow (an
agent whose model key set has no key for the default's provider is refused with `409 model_unavailable`), and the
console offers **Use account default** in a session's **Settings** tab and a confirmed switch on **Models** for every
session with a model of its own, however many: sessions in a model key set keep theirs and are switched from their own
**Settings**. `GET /v2/settings` counts
the agents that follow and those that don't, and `GET /v2/agents?limit=&cursor=&order=id` pages through all of them.
`POST /v2/runs` and `POST /v2/runs/text` without a model use the default; `/v2/decisions` keeps its own.

Channel agents whose channel and definition name no model now follow the account default from their next message.
Until now every delivery set them back to the platform default; none of them chose a model.

Only concrete model ids cross between the account and its agents: a run records the model it started on and keeps it
when paused, and its charge, usage rows, analytics and prefetched provider key are labelled with that id, never with
the alias. A default that stops working fails runs with their usual code; nothing falls back to another model.
`GET /v2/agents` items gain `effectiveModel` and `keyScope`, and `PUT /v2/agents/:key` returns `effectiveModel`.

While a release rolls out, an account whose runtime has not updated answers `/v2/settings` with `503
settings_unavailable`, and an agent whose runtime has not updated stores the default of the moment instead of
following it.
