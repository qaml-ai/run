### Console: editing a definition keeps the fields it doesn't show, and New agent and New definition no longer replace an existing one

`PUT /v2/definitions/:slug` replaces the whole stored config, and the console's edit dialog sent only the fields it
shows. Saving a definition there wiped everything else set through the API: `skills`, `tools`, `dreaming`, `browser`,
`search`, `language` and the rest. The dialog now reads the definition with `GET /v2/definitions/:slug` right before
saving, replaces only the fields it shows (model, key scope, instructions, built-ins, MCP servers, spend limit, idle
TTL) and sends the rest back as stored. Saving with a model still clears a v1 migration's `modelNeedsChoosing`.

New agent called `PUT /v2/agents/:key`, which upserts: a name already in use replaced that agent's config. The dialog
now checks the name against the agent list as you type and with `GET /v2/agents/:key` before creating. A taken name
shows "An agent named … already exists." with a link to the agent, and nothing is sent.

New definition had the same problem with `PUT /v2/definitions/:slug`. It now checks the slug against the definition
list as you type and with `GET /v2/definitions/:slug` before creating. A taken slug shows "A definition named …
already exists." with an Edit it button that opens that definition's edit dialog, and nothing is sent.
