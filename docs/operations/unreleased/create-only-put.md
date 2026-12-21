### Create-only `PUT` for agents and definitions

`PUT /v2/agents/:key` and `PUT /v2/definitions/:slug` take `If-None-Match: *` (V2-L22). With it the `PUT` only
creates: when the key or slug is in use it answers `412` with `agent_exists` or `definition_exists` and changes
nothing. Without the header both still upsert. Before this, a client that checked a name and then created it could
overwrite an agent or definition made in between. The console's **New session** (makes an agent) and
**New agent** (makes a definition) still do that until they send the header.

The check and the claim of the name are one step in the account's Durable Object, so two create-only requests for the
same new name get one success and one `412`. A deleted name can be created again (a deleted agent's key once its
deletion has finished). A create-only agent `PUT` that fails
after it claimed the key (its config is refused, or its initial run cannot start) starts the new agent's deletion and
frees the key before it answers, so the same request can be retried.

Any other `If-None-Match` value is `400 invalid_request`. For up to a day after the deploy, an account whose Durable
Object still runs the previous release answers a create-only `PUT` with `503 create_only_unavailable` and saves
nothing. The console's API proxy (`/console/v2/*`) now forwards `If-None-Match` on writes.

The TypeScript SDK takes `{ createOnly: true }` as a third argument to `agents.upsert` and `definitions.upsert`, and
the Python SDK takes `create_only=True` on `agents.upsert`. A server from before this release (a self-hosted deploy
not yet updated) ignores the header and upserts.
