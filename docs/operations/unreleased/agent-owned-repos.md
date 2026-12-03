### Deleting an agent deletes the repo camelRun made for it

An agent without a `repoId` gets a repo (`<key>-repo`) the first time it needs a workspace. Deleting the agent left
that repo and its storage behind. Now such a repo is marked as the agent's (`ownerAgentId` on `GET /v2/repos`), and
the agent's deletion deletes it and its lineage, unless another agent, a definition or a channel names it. Repos you
supply (`repoId`, `POST /v2/repos`) are never deleted with an agent. Repos provisioned before this change have no owner
and stay; `v2/scripts/orphan-agent-repos.mjs` lists the likely orphans for an account without deleting anything. To keep it, delete with `?keepRepo=true` (or `{ "keepRepo": true }`;
the SDK's `delete({ keepRepo: true })`).
