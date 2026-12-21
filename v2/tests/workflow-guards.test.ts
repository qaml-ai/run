import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { ApiError } from "../worker/src/types.ts";
import { isParkingCustomTool } from "../worker/src/lib/codemode-park-policy.ts";
import {
  applyCodemodeCallers,
  DIRECT_MODEL_TOOL_NAMES,
  directCustomToolNames,
  filterEnabledToolEntries,
  normalizeCheckpointRef,
} from "../worker/src/pi/workflow-guards.ts";

test("workflow steps select the custom handler even when a coding tool was installed first", () => {
  const tools = ["bash", "read", "write", "edit"].map(name => ({ name, client: true }));
  const coding = tools.map(tool => ({ extension: { name: "coding-tools" }, tool }));
  const custom = tools.map(tool => ({ extension: { name: "camelrun-custom-and-web" }, tool }));
  assert.deepEqual(filterEnabledToolEntries([...coding, ...custom], {
    tools, builtins: ["files", "bash"], mcpServers: [],
  }), custom);
});

test("a duplicate parking tool cannot make a synchronous webhook directly callable", () => {
  const tools = [{ name: "lookup", url: "https://example.org" }, { name: "lookup", client: true }];
  assert.deepEqual([...directCustomToolNames({ tools })], []);
});

test("filterEnabledToolEntries registers only the builtin tools listed in builtinTools", () => {
  const registered = [
    "read",
    "write",
    "edit",
    "apply_patch",
    "list_files",
    "grep_files",
    "delete_file",
    "repo_restore",
    "view_image",
    "bash",
    "web_fetch",
  ].map((name) => ({ extension: { name: name === "web_fetch" ? "camelrun-custom-and-web" : "coding-tools" }, tool: { name } }));
  registered.push({ extension: { name: "camelrun-custom-and-web" }, tool: { name: "lookup" } });
  registered.push({ extension: { name: "camelrun-mcp" }, tool: { name: "docs__search" } });
  registered.push({ extension: { name: "pi.codemode" }, tool: { name: "codemode" } });
  const cfg = {
    builtins: ["files", "bash", "web_fetch"] as const,
    tools: [{ name: "lookup" }],
    skills: [],
    mcpServers: [{ name: "docs", url: "https://mcp.example.com" }],
  };
  const all = filterEnabledToolEntries(registered, { ...cfg, builtins: [...cfg.builtins] });
  assert.equal(all.length, registered.length, "without builtinTools every tool of the enabled suites plus auto-codemode is there");
  const readOnly = filterEnabledToolEntries(registered, { ...cfg, builtins: [...cfg.builtins], builtinTools: ["read", "view_image"] });
  // Custom and MCP tools are not builtin: builtinTools leaves them alone, and callable tools auto-enable codemode.
  assert.deepEqual(readOnly.map((t) => t.tool.name).sort(), ["codemode", "docs__search", "lookup", "read", "view_image"]);
  // A listed tool still needs its suite.
  const noSuite = filterEnabledToolEntries(registered, { ...cfg, builtins: ["bash"], builtinTools: ["read", "bash"] });
  assert.deepEqual(noSuite.map((t) => t.tool.name).sort(), ["bash", "codemode", "docs__search", "lookup"]);
});

test("only selected models inherit patch from edit and workflows keep the literal list", () => {
  const registered = ["edit", "write", "apply_patch"].map(name => ({ extension: { name: "coding-tools" }, tool: { name } }));
  const enabled = (builtinTools: string[], applyPatch?: boolean, files = true) => filterEnabledToolEntries(
    registered, { builtins: files ? ["files"] : [], builtinTools, tools: [], mcpServers: [] },
    applyPatch === undefined ? undefined : { applyPatch },
  ).map(t => t.tool.name);
  assert.deepEqual(enabled(["edit", "write"], true), ["edit", "write", "apply_patch"]);
  assert.deepEqual(enabled(["edit"], true), ["edit", "apply_patch"]);
  assert.deepEqual(enabled(["write"], true), ["write"]);
  assert.deepEqual(enabled(["edit"], true, false), []);
  assert.deepEqual(enabled(["edit", "apply_patch"], false), ["edit"]);
  assert.deepEqual(enabled(["edit", "write"]), ["edit", "write"]);
  assert.deepEqual(enabled(["apply_patch"], true), ["apply_patch"]);
  assert.deepEqual(enabled(["apply_patch"]), ["apply_patch"]);
  const custom = { extension: { name: "camelrun-custom-and-web" }, tool: { name: "apply_patch" } };
  assert.deepEqual(filterEnabledToolEntries([...registered, custom], {
    builtins: [], tools: [{ name: "apply_patch" }], mcpServers: [],
  }, { applyPatch: false }), [custom]);
});

test("filterEnabledToolEntries enforces builtins, custom tools, skills, MCP, codemode, and deferred tool_search", () => {
  const registered = [
    applyCodemodeCallers({
      name: "coding",
      tools: [
        { name: "read", description: "read", parameters: {} as never, async execute() { return {}; } },
        { name: "bash", description: "bash", parameters: {} as never, async execute() { return {}; } },
      ],
    }),
    applyCodemodeCallers({
      name: "camelrun-custom-and-web",
      tools: [
        { name: "web_fetch", description: "web_fetch", parameters: {} as never, async execute() { return {}; } },
        { name: "web_search", description: "web_search", parameters: {} as never, async execute() { return {}; } },
        { name: "sync_custom", description: "sync_custom", parameters: {} as never, async execute() { return {}; } },
        { name: "async_custom", description: "async_custom", parameters: {} as never, async execute() { return {}; } },
        { name: "client_custom", description: "client_custom", deferred: true, parameters: {} as never, async execute() { return {}; } },
        { name: "sync_deferred", description: "sync_deferred", deferred: true, parameters: {} as never, async execute() { return {}; } },
        { name: "ws_custom", description: "ws_custom", parameters: {} as never, async execute() { return {}; } },
      ],
    }, new Set(["async_custom", "client_custom", "ws_custom"])),
    applyCodemodeCallers({
      name: "camelrun-human",
      tools: [{ name: "ask_human", description: "ask_human", parameters: {} as never, async execute() { return {}; } }],
    }),
    applyCodemodeCallers({
      name: "camelrun-skills",
      tools: [{ name: "read_skill", description: "read_skill", parameters: {} as never, async execute() { return {}; } }],
    }),
    applyCodemodeCallers({
      name: "camelrun-browser",
      tools: [{ name: "browser_open", description: "browser_open", parameters: {} as never, async execute() { return {}; } }],
    }),
    applyCodemodeCallers({
      name: "camelrun-delegate",
      tools: [
        { name: "delegate", description: "delegate", parameters: {} as never, async execute() { return {}; } },
        { name: "wait_agent", description: "wait_agent", parameters: {} as never, async execute() { return {}; } },
        { name: "spawn_agent", description: "spawn_agent", parameters: {} as never, async execute() { return {}; } },
        { name: "send_message", description: "send_message", parameters: {} as never, async execute() { return {}; } },
      ],
    }),
    applyCodemodeCallers({
      name: "camelrun-mcp",
      tools: [
        { name: "mcp_weather", description: "mcp_weather", deferred: true, parameters: {} as never, async execute() { return {}; } },
        { name: "mcp_confirm", description: "mcp_confirm", callers: ["model"] as const, parameters: {} as never, async execute() { return {}; } },
      ],
    }),
    applyCodemodeCallers({
      name: "camelrun-workflows",
      tools: [{ name: "run_workflow", description: "run_workflow", parameters: {} as never, async execute() { return {}; } }],
    }),
    {
      name: "pi.codemode",
      tools: [{ name: "codemode", description: "codemode", callers: ["model"] as const, parameters: {} as never, async execute() { return {}; } }],
    },
    {
      name: "tool-search",
      tools: [{ name: TOOL_SEARCH_TOOL_NAME, description: "tool_search", parameters: {} as never, async execute() { return {}; } }],
    },
  ].flatMap((ext) => (ext.tools ?? []).map((tool) => ({ extension: { name: ext.name }, tool })));

  assert.equal(isParkingCustomTool({ url: "https://hook.example.com" }), false);
  assert.equal(isParkingCustomTool({ url: "https://hook.example.com", async: true }), true);
  assert.equal(isParkingCustomTool({ client: true }), true);
  assert.equal(isParkingCustomTool({}), true);

  const extraDirect = new Set(["async_custom", "client_custom", "ws_custom"]);
  for (const entry of registered) {
    if (entry.tool.name === "codemode" || entry.tool.name === TOOL_SEARCH_TOOL_NAME) continue;
    const callers = (entry.tool as { callers?: readonly string[] }).callers;
    if (entry.tool.name === "mcp_confirm") {
      assert.deepEqual(callers, ["model"], "explicit model-only MCP exposure is preserved");
    } else if (entry.tool.name === "ask_human") {
      assert.deepEqual(callers, ["model"], "ask_human stays model-only until UI/chat flow handles codemode-nested ask_human");
    } else if (DIRECT_MODEL_TOOL_NAMES.has(entry.tool.name) || extraDirect.has(entry.tool.name)) {
      assert.deepEqual(callers, ["model", "tools"], `${entry.tool.name} callable by model and tools`);
    } else {
      assert.deepEqual(callers, ["tools"], `${entry.tool.name} codemode-only`);
    }
  }

  // Empty builtins disables everything
  const none = filterEnabledToolEntries(registered, { builtins: [], tools: [], skills: [], mcpServers: [] });
  assert.deepEqual(none.map((t) => t.tool.name), []);

  // Only workflows + sync custom tool enabled: codemode auto-enabled for callable tools; bash, read, etc. stay disabled
  const minimal = filterEnabledToolEntries(registered, {
    builtins: ["workflows"],
    tools: [{ name: "sync_custom", description: "echo", parameters: {}, url: "https://hook.example.com" }],
    skills: [],
    mcpServers: [],
  });
  assert.deepEqual(minimal.map((t) => t.tool.name).sort(), ["codemode", "run_workflow", "sync_custom"]);

  // codemode builtin works unconditionally (CODEMODE_SANDBOX is always present on the API Worker)
  const explicitCodemode = filterEnabledToolEntries(registered, { builtins: ["codemode"], tools: [], skills: [], mcpServers: [] });
  assert.deepEqual(explicitCodemode.map((t) => t.tool.name), ["codemode"]);

  // Codemode-only deferred MCP or sync webhook tools auto-enable codemode, NOT tool_search (even with non-deferred model-only mcp_confirm)
  const withMcp = filterEnabledToolEntries(registered, {
    builtins: ["bash"],
    tools: [{ name: "sync_deferred", description: "deferred sync", parameters: {}, url: "https://hook.example.com", deferred: true }],
    skills: [],
    mcpServers: [{ name: "meteo", url: "https://example.test/mcp" }],
  });
  assert.deepEqual(withMcp.map((t) => t.tool.name).sort(), ["bash", "codemode", "mcp_confirm", "mcp_weather", "sync_deferred"]);

  // Deferred parking custom tool (model-callable) DOES auto-enable tool_search
  const withDeferredParking = filterEnabledToolEntries(registered, {
    builtins: [],
    tools: [{ name: "client_custom", description: "deferred client", parameters: {}, client: true, deferred: true }],
    skills: [],
    mcpServers: [],
  });
  assert.deepEqual(
    withDeferredParking.map((t) => t.tool.name).sort(),
    ["client_custom", "codemode", TOOL_SEARCH_TOOL_NAME].sort(),
  );

  const withExplicitToolSearch = filterEnabledToolEntries(registered, {
    builtins: ["bash", "tool_search"],
    tools: [],
    skills: [],
    mcpServers: [{ name: "meteo", url: "https://example.test/mcp" }],
  });
  assert.deepEqual(withExplicitToolSearch.map((t) => t.tool.name).sort(), ["bash", "codemode", "mcp_confirm", "mcp_weather", TOOL_SEARCH_TOOL_NAME].sort());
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
