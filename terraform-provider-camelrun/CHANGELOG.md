# Changelog

## Unreleased (minor)

- Added the `camelrun_session` resource and data source over the existing v2 agents API.
- Deprecated the singular `camelrun_agent` resource and data source. Apply the
  [session moves](README.md#moving-existing-sessions-before-the-next-major-release)
  before the next major release. Definitions and the plural `camelrun_agents` lookup are unchanged.
