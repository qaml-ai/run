import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { v3Routes as sdkRoutes } from "@camelai/run/v3";
import { v3Routes } from "../../../v2/worker/src/v3-routes.ts";
import { main } from "../src/cli.ts";
import { fields } from "../src/v3-fields.ts";
import { flagName, parseV3 } from "../src/v3-options.ts";
import { commands } from "../src/v3.ts";

// createV3McpServer registers every entry in this Worker manifest. The workerd
// test in v2/tests/v3-mcp.test.ts checks it against tools/list. No exclusions.
test("every /v3/mcp tool has a distinct CLI command on the same SDK route", async () => {
  assert.deepEqual(Object.keys(commands).sort(), Object.keys(v3Routes).sort());
  assert.deepEqual(sdkRoutes, v3Routes);
  for (const name of Object.keys(fields)) assert.ok(Object.hasOwn(commands, name), `Stale CLI fields for ${name}`);
  const seen = new Set<string>();
  for (const [tool, command] of Object.entries(commands)) {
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
    const [method, path] = v3Routes[tool as keyof typeof v3Routes];
    assert.ok(help.includes(`${method} ${path}`), `Wrong route for ${command}: expected ${method} ${path}`);
    // v3-mcp.test.ts compares this same field table with live tools/list.
    // Every declared input must also be visible and parseable as a CLI option.
    const tokens = new Set(help.split(/\s+/));
    for (const [field, kind] of Object.entries(fields[tool] ?? {})) {
      const name = flagName(field);
      const flag = "--" + name;
      assert.ok(tokens.has(flag), `Missing ${flag} in help for ${command}`);
      const args = kind === "boolean" ? [flag] : [flag, "value"];
      assert.equal(parseV3(args).flags[name], kind === "boolean" ? true : "value", `${tool}.${field}`);
    }
  }
});

test("the v3 CLI audit documents each tool and its command", () => {
  const audit = readFileSync(new URL("../../../docs/v3/cli-parity.md", import.meta.url), "utf8");
  for (const [tool, command] of Object.entries(commands)) {
    const prefix = `| \`${tool}\` | \`camelrun v3 ${command}`;
    assert.ok(audit.includes(prefix + "`") || audit.includes(prefix + " "), `Missing audit row for ${tool}`);
  }
});
