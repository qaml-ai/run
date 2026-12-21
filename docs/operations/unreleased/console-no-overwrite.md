### Console: editing a definition keeps the fields it doesn't show, and New session and New agent no longer replace an existing one

`PUT /v2/definitions/:slug` replaces the whole stored config, and the console's **Edit** sheet (on a definition's
page under **Agents**) sent only the fields it shows. Saving a definition there wiped everything else set through the
API: `skills`, `tools`, `dreaming`, `browser`, `search`, `language` and the rest. The sheet now reads the definition
with `GET /v2/definitions/:slug` right before saving, replaces only the fields it shows (model, key scope,
instructions, built-ins, MCP servers and spend limit) and sends the rest back as stored. Saving with a model still
clears a v1 migration's `modelNeedsChoosing`.

**New session** on **Sessions** (which makes an agent) called `PUT /v2/agents/:key`, which upserts: a name already in
use replaced that agent's config. It now checks the name against the **Sessions** list as you type and with
`GET /v2/agents/:key` before creating. A taken name shows "A session named … already exists." with **Open it**, and
nothing is sent.

**New agent** on **Agents** (which makes a definition) had the same problem with `PUT /v2/definitions/:slug`. It now
checks the slug against the **Agents** list as you type and with `GET /v2/definitions/:slug` before creating. A taken
slug shows "An agent named … already exists." with **Edit it**, which opens that definition's page under **Agents**,
and nothing is sent.
