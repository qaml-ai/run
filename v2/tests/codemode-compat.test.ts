import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CodemodeSandbox, type CodemodeExecuteOptions } from "@earendil-works/pi-codemode";
import { scriptWithBytes } from "../codemode-sandbox/src/guest.ts";
import { formatDateTimeGlobal, rewriteCodemodeFailureOutput } from "../worker/src/pi/codemode-extension.ts";

function sandbox(t: TestContext, groups: [string, string[]][] = [], ungrouped: string[] = []) {
  const calls: [string, unknown][] = [];
  const vm = new CodemodeSandbox({
    tools: groups.flatMap(([, names]) => names).concat(ungrouped).map(name => ({
      name, execute: async (args: unknown) => { calls.push([name, args]); return name; },
    })),
    globals: [
      { ...formatDateTimeGlobal, execute: (args: unknown) => formatDateTimeGlobal.execute(args, {} as never, {} as never) },
      { name: "api", spread: true, execute: async (args: unknown) => { calls.push(["api", args]); return "api"; } },
      { name: "searchTools", execute: async () => "searchTools" },
    ],
  });
  t.after(() => vm.close());
  const run = (code: string, options?: CodemodeExecuteOptions) => vm.execute(scriptWithBytes(code, false, false, groups), options);
  return { vm, run, calls, async value(code: string, options?: CodemodeExecuteOptions) {
    const result = await run(code, options);
    if (!result.ok) assert.fail(result.error.stack ?? result.error.message);
    return result.value;
  } };
}

test("bare names share the registered function and record its full name", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["mcp__server__save"]], ["repo", ["grep"]]], ["camel__read_skill"]);
  assert.deepEqual(await value(`
    return ["read_skill" in tools, tools.read_skill === tools.camel__read_skill,
      await tools.read_skill({skill:"report"}), await tools.save({}),
      "read_skill" in tools.repo, "read_skill" in tools.mcp]
  `), [true, true, "camel__read_skill", "mcp__server__save", false, false]);
  assert.deepEqual(calls, [["camel__read_skill", { skill: "report" }], ["mcp__server__save", {}]]);
  for (const expr of ["tools.unknown", "tools.repo.read_skill", "tools.mcp.read_skill"]) {
    assert.match(String(await value(`try { return ${expr} } catch (e) { return e.message }`)), /does not exist/);
  }
});

test("bare MCP names keep the same guest wrapper as the full name", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["camel__read_skill"]]]);
  assert.deepEqual(await value(`
    return [tools.read_skill === tools.camel__read_skill, await tools.read_skill({skill:"report"})]
  `), [true, "camel__read_skill"]);
  assert.deepEqual(calls, [["camel__read_skill", { skill: "report" }]]);
});

test("ambiguous bare names are absent from in checks and list every candidate on access", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["camel__read_skill"]]], ["other__read_skill"]);
  assert.equal(await value('return "read_skill" in tools'), false);
  const message = await value(`try { await tools.read_skill({}) } catch (e) { return e instanceof TypeError && e.message }`);
  assert.match(String(message), /tools\.read_skill is ambiguous/);
  for (const part of ["tools.camel__read_skill", "tools.other__read_skill", "Use api() discovery"]) {
    assert.ok(String(message).includes(part));
  }
  assert.deepEqual(calls, []);
});

test("exact tools and discovery aliases precede bare names and reserved keys stay absent", async t => {
  const { value, calls } = sandbox(t, [], ["read_skill", "camel__read_skill", "camel__api", "camel__help",
    "camel__searchTools", "camel__then", "camel__toJSON", "camel__mcp__whatever"]);
  assert.deepEqual(await value(`
    return [await tools.read_skill({}), await tools.api("a"), await tools.help({runtime:"env.BROWSER"}),
      await tools.searchTools("x"), typeof tools.then, typeof tools.toJSON, "then" in tools, "toJSON" in tools]
  `), ["read_skill", "api", "api", "searchTools", "undefined", "undefined", false, false]);
  assert.deepEqual(calls, [["read_skill", {}], ["api", ["a"]], ["api", ["browser"]]]);
  assert.match(String(await value("try { return tools.mcp__whatever } catch(e) { return e.message }")), /await api\("mcp"\)/);
});

test("MCP aliases stringify the current value without replacing data or changing other tools", async t => {
  const groups: [string, string[]][] = [["mcp", ["bot__get_record"]], ["repo", ["get_file"]]];
  const vm = new CodemodeSandbox({
    tools: [
      { name: "bot__get_record", execute: async () => ({ toString: "data", count: 1 }) },
      { name: "get_file", execute: async () => ({ count: 1 }) },
    ],
  });
  t.after(() => vm.close());
  const result = await vm.execute(scriptWithBytes(`
    const record = await tools.Bot.GetRecord({})
    record.count++
    const file = await tools.repo.get_file({})
    return [record.toString, {...record}, JSON.parse(record), String(file), Object.keys(tools.Bot)]
  `, false, false, groups));
  if (!result.ok) assert.fail(result.error.stack ?? result.error.message);
  const expected = { toString: "data", count: 2 };
  assert.deepEqual(result.value, ["data", expected, expected, "[object Object]", ["get_record"]]);
});

test("tools.mcp describes a resolved name and executes only with arguments", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["bot__list_bots"]]]);
  for (const name of ["bot__list_bots", "list_bots", "mcp__bot__list_bots", "mcp__list_bots"]) {
    assert.deepEqual(await value(`
      const name = ${JSON.stringify(name)}
      return [await tools.mcp(name), await tools.mcp(name, {limit: 2}), await tools.mcp(name, {})]
    `), ["api", "bot__list_bots", "bot__list_bots"]);
    assert.deepEqual(calls.splice(0), [
      ["api", ["bot__list_bots"]], ["bot__list_bots", { limit: 2 }], ["bot__list_bots", {}],
    ]);
  }
});

test("tools.mcp.call accepts positional and MCP arguments without becoming a tool", async t => {
  const { value, calls, run } = sandbox(t, [["mcp", ["bot__list_installs"]]]);
  assert.deepEqual(await value(`
    return [await tools.mcp.call("list_installs", {bot:"a"}),
      await tools.mcp.call({name:"bot__list_installs", arguments:{bot:"b"}}),
      await tools.mcp.call("mcp__bot__list_installs"), Object.keys(tools.mcp)]
  `), ["bot__list_installs", "bot__list_installs", "api", ["bot__list_installs"]]);
  const missing = await run('return tools.mcp("call", {name:"bot__list_installs", arguments:{}})');
  assert.ok(!missing.ok);
  assert.match(missing.error.message, /does not exist/);
  assert.deepEqual(calls, [["bot__list_installs", {bot:"a"}], ["bot__list_installs", {bot:"b"}], ["api", ["bot__list_installs"]]]);
});

test("tools.mcp.call respects real and ambiguous call tools", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["bot__call", "bot__list"]]]);
  const args = {name:"bot__list", arguments:{}};
  assert.equal(await value('return tools.mcp.call({name:"bot__list", arguments:{}})'), "bot__call");
  assert.deepEqual(calls, [["bot__call", args]]);
  const ambiguous = sandbox(t, [["mcp", ["bot__call", "crm__call", "bot__list"]]]);
  const result = await ambiguous.run('return tools.mcp.call("bot__list", {})');
  assert.ok(!result.ok);
  assert.deepEqual(ambiguous.calls, []);
});

test("tools.mcp keeps short names that are also function properties", async t => {
  const { value } = sandbox(t, [["mcp", ["bot__name", "bot__length", "bot__call", "mcp__admin__save"]]]);
  assert.deepEqual(await value(`
    return [await tools.mcp.name({}), await tools.mcp("length", {}), await tools.mcp("call", {}),
      await tools.mcp("mcp__admin__save", {}), await tools.mcp("admin__save", {})]
  `), ["bot__name", "bot__length", "bot__call", "mcp__admin__save", "mcp__admin__save"]);
});

test("tools.mcp needs a name and is absent without an MCP namespace", async t => {
  const missing = await sandbox(t, [["mcp", ["bot__list_bots"]]]).run("await tools.mcp()");
  assert.ok(!missing.ok);
  assert.match(missing.error.message, /needs a tool name/);
  const { value } = sandbox(t, [["delegate", ["delegate", "spawn_agent"]]]);
  assert.deepEqual(await value('return ["mcp" in tools, await tools.delegate({}), await tools.delegate.spawn_agent({})]'),
    [false, "delegate", "spawn_agent"]);
});

test("namespace aliases share registered functions and keep Pi's segment and pending lookups", async t => {
  const { value } = sandbox(t, [["mcp", ["bot__list_bots", "bot__create_bot"]], ["delegate", ["delegate", "spawn_agent"]]]);
  assert.deepEqual(await value(`
    const same = tools.bot__list_bots
    return [
      [tools.mcp.bot__list_bots, tools.mcp__bot__list_bots, tools.mcp__list_bots, tools.Bot.ListBots].every(fn => fn === same),
      await tools.mcp.bot__list_bots({}), await tools.mcp__bot__create_bot({}),
      tools.api === api && tools.ALL_TOOLS === ALL_TOOLS && tools.searchTools === searchTools,
      await tools.delegate({}), tools.delegate.delegate === tools.delegate, await tools.delegate.spawn_agent({}),
      Object.keys(tools), Object.keys(tools.mcp), await tools.mcp.future.search({})
    ]
  `, { pendingNamespaces: ["mcp__future"], executePending: async name => name }),
  [true, "bot__list_bots", "bot__create_bot", true, "delegate", true, "spawn_agent",
    ["bot__list_bots", "bot__create_bot", "delegate", "spawn_agent"], ["bot__list_bots", "bot__create_bot"], "mcp__future__search"]);
});

test("MCP shortcuts leave existing and pending namespace prefixes intact", async t => {
  const { value } = sandbox(t, [["mcp", ["other__future", "other__admin", "mcp__admin__save", "bot__db__delete"]]]);
  assert.deepEqual(await value(`
    return [await tools.mcp.future.search({}), await tools.mcp__future.search({}),
      await tools.mcp.admin.save({}), await tools.mcp__admin.save({}), "mcp__delete" in tools,
      await tools.mcp("mcp__future__search", {})]
  `, { pendingNamespaces: ["mcp__future"], executePending: async name => name }),
  ["mcp__future__search", "mcp__future__search", "mcp__admin__save", "mcp__admin__save", false, "mcp__future__search"]);
});

test("unknown, wrong-server and ambiguous shortcuts fail with guidance, exact names win", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["bot__list_bots", "other__list_bots", "bot__create_bot"]],
    ["repo", ["grep_files", "api", "mcp__create_bot"]]]);
  assert.deepEqual(await value('return [await tools.mcp("create_bot"), await tools.mcp("create_bot", {})]'),
    ["api", "mcp__create_bot"]);
  assert.deepEqual(calls, [["api", ["mcp__create_bot"]], ["mcp__create_bot", {}]]);
  assert.deepEqual(await value(`
    return [await tools.api(), await tools.mcp__create_bot(), await tools.repo.grep_files({}),
      ...[() => tools.mcp__list_bots, () => tools.mcp.list_bots, () => tools.mcp__missing__create_bot,
          () => tools.mcp("list_bots"), () => tools.mcp("mcp__list_bots", {}), () => tools.mcp("grep_files", {}),
          () => tools.mcp("constructor", {}), () => tools.mcp("missing"), () => tools.mcp("missing__create_bot", {}),
          () => tools.mcp.grep_files, () => tools.missing].map(fn => {
        try { fn() } catch (e) { return e instanceof TypeError && e.message.includes("does not exist")
          && e.message.includes("tools.<name>(args)") && e.message.includes("api() discovery") }
      })]
  `), ["api", "mcp__create_bot", "grep_files", ...Array(11).fill(true)]);
});

test("shortened and reordered MCP lookups call the registered tool and preserve discovery", async t => {
  const list = "camel__analysis_list_connections";
  const names = [list, "camel__connections_find"];
  const { value, calls } = sandbox(t, [["mcp", names]]);
  assert.deepEqual(await value(`
    const fn = tools.camel.analysis_list_connections
    return [await tools.camel__list_connections({}), "camel__list_connections" in tools, "connections_list" in tools.mcp,
      [tools.camel__connections_list, tools.connections_list, tools.mcp__list_connections,
       tools.mcp.camel__list_connections, tools.mcp__camel__connections_list].every(f => f === fn),
      await tools.mcp("connections_list"), await tools.mcp("camel__connections_list", {}),
      await tools.camel__find_connections({query:"db"}), Object.keys(tools), Object.keys(tools.mcp),
      ALL_TOOLS.map(t => t.name)]
  `), [list, true, true, true, "api", list, "camel__connections_find", names, names, names]);
  assert.deepEqual(calls, [
    [list, {}], ["api", [list]], [list, {}], ["camel__connections_find", { query: "db" }],
  ]);
});

test("exact names, existing MCP shortcuts and Pi pending servers precede inferred names", async t => {
  const { value } = sandbox(t, [["mcp", ["camel__analysis_list_connections", "camel__connections_list",
    "other__list_connections", "other__data_list_connections"]], ["repo", ["connections_list"]]]);
  assert.deepEqual(await value(`
    return [await tools.connections_list({}), await tools.camel__connections_list({}),
      await tools.other__list_connections({}), await tools.mcp__list_connections({}),
      await tools.mcp("connections_list", {}), await tools.future__list_connections({})]
  `, { pendingNamespaces: ["future"], executePending: async name => name }),
  ["connections_list", "camel__connections_list", "other__list_connections", "other__list_connections",
    "camel__connections_list", "future__list_connections"]);
});

test("a named server prefers the reversed lookup to its longer suffix, regardless of registration order", async t => {
  const analysis = "camel__analysis_list_connections", catalog = "camel__connections_list";
  for (const names of [[analysis, catalog], [catalog, analysis]]) {
    const { value, calls } = sandbox(t, [["mcp", [...names, "crm__analysis_list_connections"]]]);
    assert.deepEqual(await value(`
      const fn = tools.camel__connections_list
      return ["camel__list_connections" in tools, "list_connections" in tools.mcp,
        [tools.camel__list_connections, tools.mcp.camel__list_connections, tools.mcp__camel__list_connections,
          tools.connections_list].every(f => f === fn),
        await tools.mcp("camel__list_connections"), await tools.mcp("camel__list_connections", {}),
        await tools.crm__list_connections({})]
    `), [true, false, true, "api", catalog, "crm__analysis_list_connections"]);
    assert.deepEqual(calls, [["api", [catalog]], [catalog, {}], ["crm__analysis_list_connections", {}]]);
  }
});

test("an exact registration wins even when the same server also has a reversal and suffix", async t => {
  const exact = "camel__list_connections";
  const { value, calls } = sandbox(t, [["mcp", ["camel__connections_list", "camel__analysis_list_connections", exact]]]);
  assert.deepEqual(await value(`
    return [await tools.camel__list_connections({}), await tools.mcp("camel__list_connections", {})]
  `), [exact, exact]);
  assert.deepEqual(calls, [[exact, {}], [exact, {}]]);
});

test("multiple suffix matches still suggest registered tools without dispatching", async t => {
  const { value, calls } = sandbox(t, [["mcp", [
    "camel__analysis_list_connections", "crm__analysis_list_connections", "crm__warehouse_list_connections",
  ]]]);
  assert.deepEqual(await value(`
    return ["connections_list", "mcp__list_connections", "crm__list_connections", "mcp__crm__list_connections"].map(key => {
      if (key in tools) return false
      try { tools[key]({}) } catch (e) { return e.message.includes("tools.crm__analysis_list_connections") &&
        e.message.includes("tools.crm__warehouse_list_connections") }
    })
  `), [true, true, true, true]);
  assert.deepEqual(calls, []);
});

test("short names do not cross servers or infer nested, native or action tools", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["camel__analysis_list_connections", "camel__project_deploy",
    "bot__admin_publish_bot", "bot__db__list_rows", "crm__delete_list_connections", "crm__delete_list"]],
    ["repo", ["repo_history", "analysis_list_files"]]]);
  assert.deepEqual(await value(`
    return [["bot__list_connections"], ["camel__deploy_project", "camel__project_deploy"],
      ["bot__publish_bot"], ["bot__list_rows"], ["list_files"], ["bot__repo_history", "repo_history"],
      ["crm__list_connections"], ["crm__list_delete"]].map(([key, suggestion]) => {
        if (key in tools) return false
        try { tools[key]({}) } catch (e) {
          return e instanceof TypeError && e.message.includes("api() discovery") &&
            (!suggestion || e.message.includes("tools." + suggestion))
        }
      })
  `), Array(8).fill(true));
  assert.deepEqual(calls, []);
});

test("QuickJS fills missing globals and preserves native base64, microtasks and source lines", async t => {
  const { vm, value } = sandbox(t);
  const probe = "return [typeof URL, typeof URLSearchParams, typeof TextEncoder, typeof TextDecoder, typeof structuredClone, typeof atob, typeof btoa, typeof queueMicrotask, typeof Intl, typeof fetch]";
  const bare = await vm.execute(probe);
  assert.deepEqual(bare.ok && bare.value, [...Array(5).fill("undefined"), ...Array(3).fill("function"), "undefined", "undefined"]);
  assert.deepEqual(await value(probe), [...Array(8).fill("function"), "undefined", "undefined"]);
  assert.equal(await value('return new Promise(resolve => queueMicrotask(() => resolve(atob(btoa("abc")))))'), "abc");
  const result = await vm.execute(scriptWithBytes('const x = 1;\nthrow Error("line two")', true, false));
  assert.ok(!result.ok);
  assert.match(result.error.stack!, /codemode\.js:2\b/);
});

test("URL resolves relative paths and keeps a live query through mutations", async t => {
  const { value } = sandbox(t);
  assert.equal(await value(`
    const u = new URL("http://[::1]:8080/a/b")
    u.protocol = "https"
    u.hostname = "EXAMPLE.NET"
    u.port = "443"
    u.pathname = "/c/../d"
    return u.href
  `), "https://example.net/d");
  assert.deepEqual(await value(`
    const u = new URL("../雪 a?q=a%20b#p q", "HTTPS://EXAMPLE.org:443/catalog/items/1")
    const p = u.searchParams, first = [u.href, u.origin, u.host, u.protocol, u.hash, p.get("q")]
    p.append("q", "+&")
    const second = u.toJSON()
    u.search = "?foo=1"
    const third = p.get("foo")
    u.href = "https://user:pw@example.org:8443/path"
    p.set("x", "1")
    return [...first, second, third, u, u.username, u.password, u.port, new URL("#f", u).href,
      URL.canParse("relative"), URL.parse("https://bad host/"), URL.parse("https://host:99999")]
  `), ["https://example.org/catalog/%E9%9B%AA%20a?q=a%20b#p%20q", "https://example.org", "example.org", "https:", "#p%20q", "a b",
    "https://example.org/catalog/%E9%9B%AA%20a?q=a+b&q=%2B%26#p%20q", "1", "https://user:pw@example.org:8443/path?x=1",
    "user", "pw", "8443", "https://user:pw@example.org:8443/path?x=1#f", false, null, null]);
});

test("URLSearchParams encodes forms, preserves duplicates, and tolerates malformed UTF-8", async t => {
  const { value } = sandbox(t);
  assert.deepEqual(await value(`
    const p = new URLSearchParams({q:"a b+&=~!", lang:"雪"})
    const q = new URLSearchParams([["x","1"],["a","+"],["x","2"]])
    const dup = q.getAll("x")
    q.delete("x","1")
    q.sort()
    let invalid
    try { new URLSearchParams([["no value"]]) } catch (e) { invalid = e.name }
    return [String(p), dup, [...q], q.size, q.has("x","1"), invalid, [...new URLSearchParams("?a=%FF+%zz&b&c=1=2")]]
  `), ["q=a+b%2B%26%3D%7E%21&lang=%E9%9B%AA", ["1","2"], [["a","+"],["x","2"]], 2, false, "TypeError",
    [["a","� %zz"],["b",""],["c","1=2"]]]);
});

test("formatDateTime uses IANA DST transitions and reports unsupported zones and Intl", async t => {
  const { value, run } = sandbox(t);
  assert.deepEqual(await value(`
    const fmt = d => formatDateTime(d, "en-GB", {timeZone:"Europe/Madrid", timeStyle:"short"})
    return [await fmt(new Date("2026-03-29T00:59Z")), await fmt("2026-03-29T01:00Z")]
  `), ["01:59", "03:00"]);
  for (const code of ['await formatDateTime(0,"en",{timeZone:"Bad/Zone"})', 'await formatDateTime("bad")']) {
    assert.equal((await run(code)).ok, false);
  }
  const missing = await run("new Intl.DateTimeFormat()");
  assert.ok(!missing.ok);
  const failure = rewriteCodemodeFailureOutput({ isError: true, output: [{ type: "text", text: missing.error.message }] });
  assert.match(JSON.stringify(failure), /await formatDateTime/);
});

test("MCP placeholders point to discovery and legacy help uses api unless registered", async t => {
  const { value, calls } = sandbox(t, [["mcp", ["bot__list_bots"]]]);
  for (const expr of ["tools.mcp__whatever", "tools.mcp__", "tools.mcp({})", 'tools.mcp("whatever")']) {
    assert.match(String(await value(`try { await ${expr} } catch(e) { return e.message }`)), /await api\("mcp"\)/);
  }
  assert.deepEqual(await value('return [await tools.help("communication"), await tools.help({runtime:"env.BROWSER"})]'), ["api", "api"]);
  assert.deepEqual(calls, [["api", ["communication"]], ["api", ["browser"]]]);
  assert.equal(await sandbox(t, [["repo", ["help"]]]).value("return await tools.help({})"), "help");
});
