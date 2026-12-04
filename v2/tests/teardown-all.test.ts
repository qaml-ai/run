import assert from "node:assert/strict";
import { test } from "node:test";
import { teardownAll } from "./helpers/local-camelfs.ts";
import { CleanupError } from "../worker/src/lib/reliable.ts";

test("teardownAll runs every step in the order given, bounds a hung one, and names every failure", async () => {
  const ran: string[] = [];
  const started = Date.now();
  const err = await teardownAll([
    ["dispose the Worker", () => void ran.push("dispose")],
    ["stop the daemons", () => {
      ran.push("stop");
      return new Promise(() => {}); // never settles
    }],
    ["close the server", () => {
      ran.push("close");
      throw new Error("EADDRINUSE");
    }],
    ["remove the temp dir", () => void ran.push("remove")],
  ], 50).catch((e: unknown) => e);
  assert.ok(Date.now() - started < 2_000, "the hung step is given up on at its bound");
  assert.deepEqual(ran, ["dispose", "stop", "close", "remove"]);
  assert.ok(err instanceof CleanupError);
  assert.deepEqual(err.failed, ["stop the daemons", "close the server"]);
  assert.match(err.message, /stop the daemons: .*no result within 50 ms; close the server: EADDRINUSE/);
  await teardownAll([["fine", () => {}]]);
});
