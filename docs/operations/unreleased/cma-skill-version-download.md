### Managed Agents: download a skill version

`GET /anthropic/v1/skills/:id/versions/:version/content` (the SDK's `skills.versions.download`) answers the
version's files as a zip, under one directory named for the skill (`<name>/SKILL.md` and the other files at their
uploaded paths). It was a 400 before. `latest` resolves to the skill's newest version.
