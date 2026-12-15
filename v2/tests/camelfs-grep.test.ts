import assert from "node:assert/strict";
import { test } from "node:test";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { ApiError } from "../worker/src/types.ts";

const hooks = workerHooks();
const { CamelfsLineageDO } = await import("../worker/src/camelfs/lineage-do.ts");
hooks.deregister();

// Exercise the same lineage search as grep_files, with one committed file or a live workspace.
function grep(pattern: string, text: string, vmDaemon?: (id: string, path: string, body: { pattern: string }) => Promise<unknown>) {
  const lineage = {
    requireLineage() {},
    resolveRefName: () => "refs/heads/main",
    getRunningVmByRef: () => vmDaemon ? { vm_id: "vm", head_commit: "live" } : null,
    vmDaemon,
    resolveCommit: async () => ({ hash: "head", commit: { tree: "tree" } }),
    getTreeFast: async () => [{ type: "file", path: "index.ts", hash: "blob" }],
    getBlobFast: async () => new TextEncoder().encode(text),
  };
  return CamelfsLineageDO.prototype.grep.call(lineage as never, { pattern });
}

test("grep_files translates leading flags, preserving word boundaries and valid regexes", async () => {
  const text = "PIP\npiping\nmochi\nYouTube";
  const result = await grep("(?i)\\bpip\\b|mochi", text);
  assert.deepEqual(result.matches.map(m => m.line), [1, 3]);
  assert.equal("warning" in result, false);
  assert.deepEqual((await grep("(?i)youtube|mochi", text)).matches.map(m => m.line), [3, 4]);
  assert.deepEqual((await grep("^pi.+|mochi$", text)).matches.map(m => m.line), [2, 3]);
  // grep scans one line at a time. Unicode line separators still exercise JS multiline and dotAll.
  assert.equal((await grep("(?m)^end", "start\u2028end")).matches.length, 1);
  assert.equal((await grep("(?s)start.end", "start\u2028end")).matches.length, 1);
  assert.equal((await grep("(?is)(?m)start.end", "Start\u2028End")).matches.length, 1);
});

test("grep_files quotes all metacharacters on syntax errors and reports the fallback even on a miss", async () => {
  const result = await grep("ctx.agent(", "ctxXagent()\n  ctx.agent()");
  assert.deepEqual(result.matches, [{ path: "index.ts", line: 2, column: 3, text: "  ctx.agent()" }]);
  assert.match(result.warning!, /pattern is not a valid regex \(.*\); searched literally/);
  assert.equal((await grep("(?i)ctx.agent(", "CTX.AGENT()")).matches.length, 1);
  const miss = await grep("foo[", "foo");
  assert.deepEqual(miss.matches, []);
  assert.match(miss.warning!, /searched literally/);
  await assert.rejects(grep("", "abc"), /pattern is required/);
});

test("grep_files lets Go parse live patterns first and retries only malformed expressions", async () => {
  const sent: string[] = [];
  const search = async (_id: string, path: string, body: { pattern: string }) => {
    assert.equal(path, "/grep_files");
    sent.push(body.pattern);
    if (body.pattern === "(?i)ctx.agent(") throw new ApiError(400, "invalid_request", "invalid regex pattern: missing closing )");
    if (body.pattern === "oops") throw new ApiError(400, "invalid_request", "bad path");
    return { matches: [] };
  };
  assert.deepEqual(await grep("(?i)youtube", "", search), { commit: "live", matches: [] });
  const result = await grep("(?i)ctx.agent(", "", search);
  assert.match(result.warning!, /searched literally/);
  await assert.rejects(grep("oops", "", search), /bad path/);
  assert.deepEqual(sent, ["(?i)youtube", "(?i)ctx.agent(", "(?i)ctx\\.agent\\(", "oops"]);
});
