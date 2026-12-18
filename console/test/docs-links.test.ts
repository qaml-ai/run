import { expect, it } from "vitest";
import { DOCS, docsUrl, GOALS_GUIDE, type DocsPage } from "@/lib/docs";

it("sends the two guides the docs site doesn't publish to their GitHub copies", () => {
  expect(docsUrl("mcp-server")).toBe("https://github.com/qaml-ai/run/blob/main/docs/guides/mcp-server.md");
  expect(docsUrl("export")).toBe("https://github.com/qaml-ai/run/blob/main/docs/guides/otel.md");
  expect(GOALS_GUIDE).toBe("https://github.com/qaml-ai/run/blob/main/docs/guides/mcp-server.md#end-users-goals-and-customer-events");
});

it("keeps every other page on the docs site", () => {
  const pages: DocsPage[] = [
    "overview", "quickstart", "concepts", "tools", "definitions", "channels", "files", "models-and-keys", "authentication",
    "pricing", "observability", "events", "production", "limits", "human-input",
  ];
  for (const page of pages) expect(docsUrl(page)).toBe(`${DOCS}/${page}`);
});
