### Proxied credentials: a native `/v2/credentials` API

Give agents API keys they never see. Store a credential with `PUT /v2/credentials/:key`, giving `value`, `envName`,
`allowedHosts` and an optional `inject`. Attach it with `credentials: [{ credential }]` on a definition or an agent.
The sandbox's variable holds a placeholder. The egress gateway substitutes the value only on HTTPS requests to the
credential's hosts. Responses are passed on unmodified, as in Claude Managed Agents: an upstream that echoes
the value puts it in the sandbox. Guide:
`docs/guides/proxied-credentials.md`.

- **Who can manage them.** Tenant API keys only. OAuth tokens and agent tokens are refused. Scopes are
  `credential:write` and `credential:read`.
- **Changes reach running sandboxes.** A rotation, a host change or a delete applies on their next request. A delete
  followed by a re-create never revives old bindings.
- **git over HTTPS** works through `git: { username }` on an attachment.
- **Audit.** `GET /v2/credentials/:key/audit` lists admin events. Per-request usage goes to Analytics Engine.
- **Gateway changes for facade vault credentials too.**
  - Responses are not masked or rewritten; the sandbox's `Accept-Encoding` is sent as it is.
  - Values are never substituted to IP addresses or to ports other than 443.
  - A host the credential does not allow keeps the placeholder before any 502.
  - Requests without a placeholder skip the vault lookup.
- **Agent reads.** `GET /v2/agents/:id` no longer returns `egressSecrets` (placeholders); an operator's admin read
  still does.
