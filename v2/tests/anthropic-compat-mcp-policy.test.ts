import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { camelConfigFor, normalizeTools, toolClassifier } from "../worker/src/compat/anthropic/mapping.ts";
import { approvalListMatches, importedApprovals } from "../worker/src/lib/approval.ts";

/**
 * Managed Agents MCP toolset permissions, mapped onto camelRun's `approvalRequired` and MCP allow/deny lists.
 * Anthropic's semantics: an `mcp_toolset` defaults to `always_ask`; a `configs` entry overrides `default_config` for
 * that one tool; every tool not listed (including tools the server reports later, and deferred tools found by
 * tool_search) gets `default_config`. A disabled tool does not exist for the model. Each case asserts that a tool
 * waits for approval exactly when Anthropic's would.
 */

type Raw = Record<string, unknown>;

function agentWith(tools: Raw[], servers: string[] = ["docs"]): Raw {
  const mcp_servers = servers.map((name) => ({ type: "url", name, url: `https://${name.replace(/_/g, "-")}.example.com/mcp` }));
  return {
    model: { id: "mock/echo" },
    system: "",
    mcp_servers,
    tools: normalizeTools(tools, new Set(servers)),
    skills: [],
  };
}

function config(tools: Raw[], servers?: string[]) {
  return camelConfigFor(agentWith(tools, servers), { model: { anthropicDirect: true } });
}

/** Whether camelRun would ask before `tool` runs, through the same matcher the engine uses. */
function asks(tools: Raw[], tool: string, servers?: string[]): boolean {
  return approvalListMatches(config(tools, servers).approvalRequired, tool);
}

const allow = { type: "always_allow" };
const ask = { type: "always_ask" };

describe("Managed Agents MCP permission mapping", () => {
  it("default always_ask (implicit) with one tool always_allow: every other tool still asks", () => {
    const tools = [{ type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "search", permission_policy: allow }] }];
    assert.equal(asks(tools, "docs__search"), false);
    assert.equal(asks(tools, "docs__delete_page"), true, "an unlisted tool takes the always_ask default");
    assert.equal(asks(tools, "docs__added_later"), true, "a tool the server reports later takes the default");
    assert.deepEqual(config(tools).approvalRequired, ["docs__*", "!docs__search"]);
  });

  it("default always_ask (explicit) with several always_allow and an explicit always_ask", () => {
    const tools = [
      {
        type: "mcp_toolset",
        mcp_server_name: "docs",
        default_config: { permission_policy: ask },
        configs: [
          { name: "search", permission_policy: allow },
          { name: "get_page", permission_policy: allow },
          { name: "delete_page", permission_policy: ask },
          { name: "list_pages" },
        ],
      },
    ];
    assert.equal(asks(tools, "docs__search"), false);
    assert.equal(asks(tools, "docs__get_page"), false);
    assert.equal(asks(tools, "docs__delete_page"), true);
    assert.equal(asks(tools, "docs__list_pages"), true, "a listed tool with no policy inherits always_ask");
    assert.equal(asks(tools, "docs__unlisted"), true);
  });

  it("default always_ask with no overrides asks for every tool", () => {
    const tools = [{ type: "mcp_toolset", mcp_server_name: "docs" }];
    for (const t of ["docs__search", "docs__anything", "docs__"]) assert.equal(asks(tools, t), true, t);
  });

  it("default always_allow with some always_ask: only those ask, unlisted tools run", () => {
    const tools = [
      {
        type: "mcp_toolset",
        mcp_server_name: "docs",
        default_config: { permission_policy: allow },
        configs: [{ name: "delete_page", permission_policy: ask }, { name: "search", permission_policy: allow }],
      },
    ];
    assert.equal(asks(tools, "docs__delete_page"), true);
    assert.equal(asks(tools, "docs__search"), false);
    assert.equal(asks(tools, "docs__unlisted"), false, "an unlisted tool takes the always_allow default");
    assert.deepEqual(config(tools).approvalRequired, ["docs__delete_page"]);
  });

  it("default always_allow with no overrides never asks", () => {
    const tools = [{ type: "mcp_toolset", mcp_server_name: "docs", default_config: { permission_policy: allow } }];
    assert.equal(asks(tools, "docs__anything"), false);
    assert.deepEqual(config(tools).approvalRequired, []);
  });

  it("allowlist (default disabled): only enabled tools are registered, each with its own or the default policy", () => {
    const tools = [
      {
        type: "mcp_toolset",
        mcp_server_name: "docs",
        default_config: { enabled: false },
        configs: [{ name: "search", enabled: true, permission_policy: allow }, { name: "get_page", enabled: true }],
      },
    ];
    const cfg = config(tools);
    assert.deepEqual(cfg.mcpServers?.[0]?.allowTools, ["search", "get_page"]);
    assert.equal(cfg.mcpServers?.[0]?.denyTools, undefined);
    assert.equal(asks(tools, "docs__search"), false);
    assert.equal(asks(tools, "docs__get_page"), true, "inherits the always_ask default");
  });

  it("a tool disabled under an enabled default is never registered (denyTools), whatever its policy", () => {
    const tools = [
      {
        type: "mcp_toolset",
        mcp_server_name: "docs",
        default_config: { permission_policy: allow },
        configs: [{ name: "purge", enabled: false, permission_policy: allow }],
      },
    ];
    const cfg = config(tools);
    assert.equal(cfg.mcpServers?.[0]?.allowTools, undefined);
    assert.deepEqual(cfg.mcpServers?.[0]?.denyTools, ["purge"]);
  });

  it("deferred tools: the policy is a name rule applied when the tool is called, so discovery time does not matter", () => {
    // camelRun defers MCP discovery to run start and lets tool_search load tools later; the gate sees the qualified
    // name at call time. The always_ask prefix therefore covers any tool the server adds, and an exemption is exact.
    const tools = [{ type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "search", permission_policy: allow }] }];
    const list = config(tools).approvalRequired;
    assert.equal(approvalListMatches(list, "docs__search_v2"), true, "an exemption is exact, never a prefix");
    assert.equal(approvalListMatches(list, "docs__searc"), true);
  });

  it("servers are independent, and a name another server's rule could also claim keeps asking (fail closed)", () => {
    const tools = [
      { type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "search", permission_policy: allow }] },
      { type: "mcp_toolset", mcp_server_name: "crm", default_config: { permission_policy: allow } },
    ];
    assert.equal(asks(tools, "crm__update", ["docs", "crm"]), false);
    assert.equal(asks(tools, "docs__update", ["docs", "crm"]), true);

    // Server 'a' tool 'b__c' and server 'a__b' tool 'c' are both 'a__b__c'. 'a__b' defaults to always_ask, so the
    // exemption for 'a''s tool is not emitted: the shared name asks.
    const clash = [
      { type: "mcp_toolset", mcp_server_name: "a", configs: [{ name: "b__c", permission_policy: allow }] },
      { type: "mcp_toolset", mcp_server_name: "a__b" },
    ];
    assert.equal(asks(clash, "a__b__c", ["a", "a__b"]), true);
    assert.ok(!config(clash, ["a", "a__b"]).approvalRequired?.includes("!a__b__c"));
  });

  it("refuses 'auto' and per-tool policies on names camelRun cannot express", () => {
    assert.throws(
      () => config([{ type: "mcp_toolset", mcp_server_name: "docs", default_config: { permission_policy: { type: "auto" } } }]),
      /auto/,
    );
    assert.throws(
      () => config([{ type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "a tool", permission_policy: allow }] }]),
      /permission_policy/,
    );
    // The same odd name with no policy of its own is fine: the server-wide rule covers it.
    assert.equal(asks([{ type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "a tool" }] }], "docs__a tool"), true);
  });

  it("the agent toolset: always_allow default with bash always_ask asks only for bash", () => {
    const tools = [{ type: "agent_toolset_20260401", configs: [{ name: "bash", permission_policy: ask }] }];
    const cfg = config(tools, []);
    assert.deepEqual(cfg.approvalRequired, ["bash"]);
    assert.equal(approvalListMatches(cfg.approvalRequired, "read"), false);
  });

  it("only grants apply_patch with both edit and write, and honours either approval", () => {
    for (const name of ["edit", "write"]) {
      const type = "agent_toolset_20260401";
      const restricted = config([{ type, configs: [{ name, enabled: false }] }], []);
      assert.ok(!restricted.builtinTools?.includes("apply_patch"));
      const tools = [{ type, configs: [{ name, permission_policy: ask }] }];
      const cfg = config(tools, []);
      assert.ok(cfg.builtinTools?.includes("apply_patch"));
      assert.ok(cfg.approvalRequired?.includes("apply_patch"));
      assert.equal(toolClassifier(agentWith(tools, [])).askTools("apply_patch"), true);
    }
  });

  it("the event classifier agrees with the engine's gate", () => {
    const tools = [{ type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "search", permission_policy: allow }] }];
    const c = toolClassifier(agentWith(tools));
    assert.equal(c.askTools("docs__search"), false);
    assert.equal(c.askTools("docs__delete"), true);
  });
});

describe("approvalListMatches", () => {
  it("gates a patch under existing file mutation rules, even without an explicit apply_patch entry", () => {
    for (const name of ["edit", "write", "delete_file", "apply_patch", "wri*"]) {
      assert.equal(approvalListMatches([name], "apply_patch"), true, name);
    }
    assert.equal(approvalListMatches(["read", "wri*", "!write"], "apply_patch"), false);
    assert.equal(approvalListMatches(["edit", "!apply_patch"], "apply_patch"), true);
    const full = ["write", ...Array.from({ length: 255 }, (_, i) => `tool_${i}`)];
    assert.deepEqual(importedApprovals(full), full, "a full approval list keeps every existing rule");
    assert.equal(approvalListMatches(importedApprovals(full), "apply_patch"), true);
  });

  it("exact entries ask; prefixes ask unless the exact name is exempted; an exemption never lifts an exact entry", () => {
    assert.equal(approvalListMatches(undefined, "x"), false);
    assert.equal(approvalListMatches(["bash"], "bash"), true);
    assert.equal(approvalListMatches(["docs__*"], "docs__a"), true);
    assert.equal(approvalListMatches(["docs__*", "!docs__a"], "docs__a"), false);
    assert.equal(approvalListMatches(["docs__*", "!docs__a"], "docs__b"), true);
    assert.equal(approvalListMatches(["!docs__a"], "docs__a"), false, "an exemption alone grants nothing and asks nothing");
    assert.equal(approvalListMatches(["docs__a", "!docs__a"], "docs__a"), true, "exact beats exemption");
    assert.equal(approvalListMatches(["*", "!bash"], "bash"), false);
    assert.equal(approvalListMatches(["*", "!bash"], "web_fetch"), true);
  });
});
