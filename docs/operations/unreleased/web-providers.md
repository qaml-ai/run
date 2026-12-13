## Web tools (CE-129)

Connected Context.dev and Firecrawl accounts now handle web search before the deployment default,
including for existing agents. An explicit agent search provider still wins. Agents can extract
structured data and capture screenshots.
BYOK calls cost $0 from camelRun. Ambiguous paid requests never fall through to another paid provider.

Config changes: optional account and agent `webProviders.enabled` and `webProviders.order` in REST,
Hosted MCP and the console. No new deployment settings. See `docs/guides/tools.md`.
