# Tenant isolation contract

Every v2 request is authenticated as one of:

- a tenant API key: `cr_live_<tenantId>.<id>_<secret>`;
- an agent token: `agt_tok_<tenantId>.<agentId>.<secret>`;
- an OAuth access token from the hosted OAuth server;
- the operator's `X-Admin-Key` together with an explicit `X-Tenant-Id`.

The code is in `v2/worker/src/auth.ts`.

- **Routing.** A token carries its tenant id. The Worker sends the request to
  that tenant's `TenantDO`, which compares the token's SHA-256 hash with its
  own `api_keys` or agent index. It then resolves the agent within that tenant
  only (`authorizeAndPrepareRun`). Another tenant's agent isn't found.
- **State.** Each tenant's keys, credit, definitions, skills, repos, channels
  and webhooks live in its own `TenantDO`. Each agent's history, runs and
  events live in its own `AgentDO`. No database is shared between tenants.
- **Scopes.** An agent token is limited to one agent, with `agent:run`,
  `agent:read` and `agent:input` (`v2/worker/src/lib/scopes.ts`). It can't
  delete the agent or change its configuration. Tenant keys and OAuth tokens
  carry scopes checked per route.
- **Generated code.** Codemode runs in a per-agent QuickJS sandbox DO, and
  shell commands run as an unprivileged user in a container that belongs to
  one repo lineage (see [Sandbox](sandbox.md)). Tenant ownership is enforced
  by the Worker and DOs around them, not by the sandbox.
- **Repo blobs.** A lineage reads only blobs in its own `blob_index`. The
  container gets no blob credential (`v2/docs/CAMELFS_SECURITY.md`).
- **Application tools.** Tools served by the tenant's SDK process, webhook or
  MCP server are trusted code in the tenant's application. Applications must
  limit them to the intended data and credentials. Model-supplied arguments
  aren't a trusted source of identity; signed tool calls carry the agent
  subject (`sub`) and the authenticated actor (`act`).
- **The operator key.** `ADMIN_SECRET` acts as any tenant. It's a single
  secret with no scoping; keep it to operators and to ingress.
- **Network.** Container egress is unfiltered (see [Sandbox](sandbox.md#workspace-shells-bash)).
