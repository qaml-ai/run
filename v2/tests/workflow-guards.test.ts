import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { ApiError } from "../worker/src/types.ts";
import { filterEnabledToolEntries, normalizeCheckpointRef } from "../worker/src/pi/workflow-guards.ts";

test("filterEnabledToolEntries enforces builtins, custom tools, skills, MCP, codemode, and deferred tool_search", () => {
  const registered = [
    { extension: { name: "coding" }, tool: { name: "read" } },
    { extension: { name: "coding" }, tool: { name: "bash" } },
    { extension: { name: "camelrun-custom-and-web" }, tool: { name: "web_fetch" } },
    { extension: { name: "camelrun-custom-and-web" }, tool: { name: "web_search" } },
    { extension: { name: "camelrun-custom-and-web" }, tool: { name: "custom_echo" } },
    { extension: { name: "camelrun-human" }, tool: { name: "ask_human" } },
    { extension: { name: "camelrun-skills" }, tool: { name: "read_skill" } },
    { extension: { name: "camelrun-browser" }, tool: { name: "browser_open" } },
    { extension: { name: "camelrun-delegate" }, tool: { name: "delegate_spawn" } },
    { extension: { name: "camelrun-mcp" }, tool: { name: "mcp_weather", deferred: true } },
    { extension: { name: "pi.codemode" }, tool: { name: "codemode" } },
    { extension: { name: "camelrun-workflows" }, tool: { name: "run_workflow" } },
    { extension: { name: "tool-search" }, tool: { name: TOOL_SEARCH_TOOL_NAME } },
  ];

  // Empty builtins disables everything
  const none = filterEnabledToolEntries(
    registered,
    { builtins: [], tools: [], skills: [], mcpServers: [] },
    { hasCodemodeSandbox: true },
  );
  assert.deepEqual(none.map((t) => t.tool.name), []);

  // Only workflows + custom tool enabled: bash, read, web_fetch, browser, delegate, ask_human stay disabled
  const minimal = filterEnabledToolEntries(
    registered,
    {
      builtins: ["workflows"],
      tools: [{ name: "custom_echo", description: "echo", parameters: {} }],
      skills: [],
      mcpServers: [],
    },
    { hasCodemodeSandbox: true },
  );
  assert.deepEqual(
    minimal.map((t) => t.tool.name).sort(),
    ["custom_echo", "run_workflow"],
  );

  // codemode requires BOTH builtin AND sandbox binding
  const noSandbox = filterEnabledToolEntries(
    registered,
    { builtins: ["codemode"], tools: [], skills: [], mcpServers: [] },
    { hasCodemodeSandbox: false },
  );
  assert.deepEqual(noSandbox.map((t) => t.tool.name), []);

  const withSandbox = filterEnabledToolEntries(
    registered,
    { builtins: ["codemode"], tools: [], skills: [], mcpServers: [] },
    { hasCodemodeSandbox: true },
  );
  assert.deepEqual(withSandbox.map((t) => t.tool.name), ["codemode"]);

  // MCP deferred tool automatically enables tool_search
  const withMcp = filterEnabledToolEntries(
    registered,
    {
      builtins: ["bash"],
      tools: [],
      skills: [],
      mcpServers: [{ name: "meteo", url: "https://example.test/mcp" }],
    },
    { hasCodemodeSandbox: false },
  );
  assert.deepEqual(
    withMcp.map((t) => t.tool.name).sort(),
    ["bash", "mcp_weather", TOOL_SEARCH_TOOL_NAME].sort(),
  );
});

test("normalizeCheckpointRef namespaces strictly under refs/checkpoints/ and rejects ref escapes", () => {
  assert.equal(normalizeCheckpointRef("", 1700000000000), "refs/checkpoints/cp-1700000000000");
  assert.equal(normalizeCheckpointRef("   ", 1700000000000), "refs/checkpoints/cp-1700000000000");
  assert.equal(normalizeCheckpointRef("record workflow output"), "refs/checkpoints/record-workflow-output");
  assert.equal(normalizeCheckpointRef("refs/checkpoints/step-1"), "refs/checkpoints/step-1");
  assert.equal(normalizeCheckpointRef("v1.0/step_2"), "refs/checkpoints/v1.0/step_2");

  const forbidden = [
    "refs/heads/main",
    "refs/tags/v1",
    "refs/remotes/origin/main",
    "refs",
    "refs/checkpoints/",
    "refs/checkpoints/refs/heads/main",
    "refs/checkpoints/../heads/main",
    "../heads/main",
    "foo/../../heads/main",
    "foo/./bar",
    "foo/refs/bar",
    "/leading",
    "trailing/",
    "a//b",
    "a\\b",
    "...",
    "---",
    ".hidden",
  ];
  for (const bad of forbidden) {
    assert.throws(
      () => normalizeCheckpointRef(bad),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "invalid_checkpoint_ref",
      `expected invalid_checkpoint_ref for ${JSON.stringify(bad)}`,
    );
  }
});
