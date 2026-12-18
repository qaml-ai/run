/** The docs site people read (run.camelai.com/docs/*.md is the same text as Markdown, for coding agents). */
export const DOCS = "https://camelai.com/docs/camelrun";

export type DocsPage =
  | "overview" | "quickstart" | "concepts" | "tools" | "definitions" | "channels" | "files" | "models-and-keys" | "authentication"
  | "pricing" | "observability" | "export" | "events" | "production" | "mcp-server" | "limits" | "human-input";

export const docsUrl = (page: DocsPage) => `${DOCS}/${page}`;

/**
 * How goals work: the "End users, goals and customer events" section of the MCP server guide. The docs site doesn't
 * publish that guide (camelai.com/docs/camelrun/mcp-server is a 404 on 2026-12-17), so this is the guide's own page in
 * the public repository. Point it at the docs site once the guide is published there.
 */
export const GOALS_GUIDE = "https://github.com/qaml-ai/run/blob/main/docs/guides/mcp-server.md#end-users-goals-and-customer-events";
