import { expect, it } from "vitest";
import { DOCS, docsUrl, GOALS_GUIDE, type DocsPage } from "@/lib/docs";

it("sends the MCP server guide and the export page to the docs site", () => {
  expect(docsUrl("mcp-server")).toBe("https://camelai.com/docs/camelrun/mcp-server");
  expect(docsUrl("export")).toBe("https://camelai.com/docs/camelrun/export");
  expect(GOALS_GUIDE).toBe("https://camelai.com/docs/camelrun/mcp-server#people-goals-customer-events-and-experiments");
});

it("keeps every page on the docs site", () => {
  const pages: DocsPage[] = [
    "overview", "quickstart", "concepts", "tools", "agents", "channels", "files", "models-and-keys", "authentication",
    "pricing", "observability", "events", "production", "limits", "human-input", "mcp-server", "export",
  ];
  for (const page of pages) expect(docsUrl(page)).toBe(`${DOCS}/${page}`);
});
