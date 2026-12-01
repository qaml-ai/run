import assert from "node:assert/strict";
import { test } from "node:test";
import { CamelRun, type FetchLike } from "../sdk/src/index.ts";

test("SDK uses the hosted origin by default and preserves explicit base URLs", async (t) => {
  const fetch = t.mock.fn<FetchLike>(async () => Response.json({ tenantId: "tnt_test" }));
  const apiKey = "sdk-test-key";
  const hosted = new CamelRun({ apiKey, fetch });
  const custom = new CamelRun({ apiKey, baseUrl: "https://local.example/", fetch });

  assert.equal((await hosted.me()).tenantId, "tnt_test");
  assert.equal((await custom.me()).tenantId, "tnt_test");
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init?.headers?.Authorization]), [
    ["https://run.camelai.com/v2/me", `Bearer ${apiKey}`],
    ["https://local.example/v2/me", `Bearer ${apiKey}`],
  ]);
});
