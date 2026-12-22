import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { v3Routes as sdkRoutes, type V3Operation } from "@camelai/run/v3";
import { v3Routes } from "../../../v2/worker/src/v3-routes.ts";
import { main } from "../src/cli.ts";
import { fields, type Fields } from "../src/v3-fields.ts";
import { parseV3, positional, requestOptions } from "../src/v3-options.ts";
import { commands } from "../src/v3.ts";

// Exercise each flag separately so another field cannot supply its value.
// The live schema test in v3-mcp.test.ts checks the same field table.
const samples: Record<Fields[string], [string | boolean, unknown][]> = {
  text: [["007", "007"]],
  number: [["1.25", 1.25]],
  integer: [["13", 13]],
  boolean: [[true, true], [false, false]],
  json: [['{"nested":[3]}', { nested: [3] }]],
  list: [["alpha,beta", ["alpha", "beta"]]],
  sequence: [["latest", "latest"], ["13", 13]],
  answer: [["plain text", "plain text"], ['{"ok":true}', { ok: true }]],
};

function checkFlags(tool: V3Operation, help: string) {
  const tokens = new Set(help.split(/\s+/));
  const [method] = v3Routes[tool];
  for (const [field, kind] of Object.entries(fields[tool] ?? {})) {
    const name = field === "url" ? "webhook-url" : field.replace(/[A-Z]/g, "-$&").toLowerCase();
    assert.ok(tokens.has("--" + name), `Missing --${name} in help for ${tool}`);
    for (const [raw, expected] of samples[kind]) {
      const flag = (raw === false ? "--no-" : "--") + name;
      const args = typeof raw === "string" ? [flag, raw] : [flag];
      if (tool === "create_webhook" && field !== "url") args.push("--webhook-url", "https://example.org/hook");
      if (tool.endsWith("_webhook") || method === "DELETE") args.push("--yes");
      const words = positional[tool] && positional[tool] !== field ? ["required text"] : [];
      const label = `${tool} ${flag} must send ${field}`;
      const { flags } = parseV3(args);
      assert.equal(flags[flag.slice(2)], typeof raw === "string" ? raw : true, label);
      const { query, body, idempotencyKey, traceparent } = requestOptions(tool, flags, words);
      const retryHeader = tool === "create_session" && field === "idempotencyKey";
      const inHeader = retryHeader || field === "traceparent";
      const inQuery = method === "GET" || method === "DELETE" || field === "secretsFrom";
      assert.equal(idempotencyKey, retryHeader ? expected : undefined, label);
      assert.equal(traceparent, field === "traceparent" ? expected : undefined, label);
      assert.equal(query[field], inQuery ? String(expected) : undefined, label);
      assert.deepEqual(body?.[field], inHeader || inQuery ? undefined : expected, label);
    }
  }
}

// createV3McpServer registers every entry in this Worker manifest. The workerd
// test in v2/tests/v3-mcp.test.ts checks it against tools/list. No exclusions.
test("every /v3/mcp tool has a distinct CLI command on the same SDK route", async () => {
  assert.deepEqual(Object.keys(commands).sort(), Object.keys(v3Routes).sort());
  assert.deepEqual(sdkRoutes, v3Routes);
  assert.equal(commands.list_models, "models list");
  assert.equal(commands.get_model, "models get");
  for (const name of Object.keys(fields)) assert.ok(Object.hasOwn(commands, name), `Stale CLI fields for ${name}`);
  const seen = new Set<string>();
  for (const tool of Object.keys(commands) as V3Operation[]) {
    const command = commands[tool];
    assert.ok(!seen.has(command), `${tool} duplicates camelrun v3 ${command}`);
    seen.add(command);

    // Exercise dispatch through the executable's entry point. A dead mapping
    // or a fallback to the generic help page should fail here.
    let help = "";
    const code = await main(["v3", ...command.split(" "), "--help"], {
      env: { CAMELRUN_CONFIG: "/dev/null" }, tty: true,
      out: text => { help += text; }, err: text => assert.fail(text), write: text => assert.fail(text),
    });
    assert.equal(code, 0, tool);
    assert.ok(help.includes(`camelrun v3 ${command}`), `Missing command help for ${tool}`);
    const [method, path] = v3Routes[tool];
    assert.ok(help.includes(`${method} ${path}`), `Wrong route for ${command}: expected ${method} ${path}`);
    checkFlags(tool, help);
  }
});

test("the v3 CLI audit documents each tool and its command", () => {
  const audit = readFileSync(new URL("../../../docs/v3/cli-parity.md", import.meta.url), "utf8");
  const count = Object.keys(v3Routes).length;
  assert.equal(audit.match(/^All (\d+) hosted v3 MCP tools/m)?.[1], String(count), "CLI intro tool count");
  assert.equal(audit.match(/^\| `/gm)?.length, count, "CLI audit row count");
  for (const [tool, command] of Object.entries(commands)) {
    const prefix = `| \`${tool}\` | \`camelrun v3 ${command}`;
    assert.ok(audit.includes(prefix + "`") || audit.includes(prefix + " "), `Missing audit row for ${tool}`);
  }
});
