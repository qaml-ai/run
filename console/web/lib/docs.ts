/** The docs site people read (run.camelai.com/docs/*.md is the same text as Markdown, for coding agents). */
export const DOCS = "https://camelai.com/docs/camelrun";

export type DocsPage =
  | "overview" | "quickstart" | "concepts" | "tools" | "agents" | "channels" | "files" | "models-and-keys" | "authentication"
  | "pricing" | "observability" | "export" | "events" | "production" | "mcp-server" | "limits" | "human-input";

export const docsUrl = (page: DocsPage) => `${DOCS}/${page}`;

/** How goals work: the "People, goals, customer events, and experiments" section of the MCP server guide. */
export const GOALS_GUIDE = `${DOCS}/mcp-server#people-goals-customer-events-and-experiments`;
