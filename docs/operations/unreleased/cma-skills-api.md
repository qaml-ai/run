### v2: Skills API on the Claude Managed Agents facade

`/anthropic/v1/skills` now serves the Skills API with the official SDK (`client.skills`, and `client.beta.skills` from
SDK 1.14.0): create a skill from a multipart upload of its directory (`SKILL.md` plus files, optional
`display_name`), list, retrieve and delete it, and create, list, retrieve (`latest` included) and delete its versions,
with Anthropic's current shapes and its documented upload rules. Each version is stored as its own camelRun tenant
skill (`cma/<name>/<version id>`), so an agent's `skills: [{ type: "custom", skill_id, version }]` runs exactly the
pinned version, and `latest` the newest version when the session is created. Agents that reference a camelRun skill
slug keep working (unpinned).

Explicit 400s: prebuilt (`anthropic`) skills, `source=anthropic`, the `skills-2025-10-02` beta shapes, a version
download, binary files and uploads over camelRun's 512 KiB / 50-file skill limit. Agent and session writes now refuse
a missing skill or pinned version (404). The importer still does not copy custom skills: the report now says to
upload them through `/anthropic/v1/skills` and point the agent at the new id. camelRun skill descriptions may now be
1,024 characters (was 1,000), as Anthropic's. Details: `v2/docs/compat/anthropic-managed-agents.md`, "Skills".
