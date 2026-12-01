# camelRun v2 onboarding and SDK release

Both API hosts now serve `/SKILL.md` and `/llms-full.txt` and forward the v2 and compatibility APIs. Retired v1 requests still return `410` and include the migration guide and v2 URLs. The `@camelai/run` v2 release builds from `v2/sdk/`, and the ChatGPT onboarding skill uses v2 Hosted MCP tools.
