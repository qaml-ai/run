import { it } from "@effect/vitest";
import assert from "node:assert/strict";
import ingress from "../../ingress/index.ts";
import { CAMELAI_INGRESS } from "../helpers/public-hosts.ts";

it("keeps concurrent ingress binding calls and native responses request-scoped", async () => {
  const request = new Request("https://run.camelai.com/v2/agents/example/ws", {
    headers: { upgrade: "websocket" },
  });
  const firstResponse = new Response("first");
  const secondResponse = new Response("second");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const first = ingress.fetch(request, {
    ...CAMELAI_INGRESS,
    V2: {
      async fetch(forwarded) {
        entered.resolve();
        assert.equal(forwarded, request);
        return release.promise;
      },
    },
  });

  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("first binding did not receive the request"))]);
    const second = await ingress.fetch(request, {
      ...CAMELAI_INGRESS,
      V2: {
        async fetch(forwarded) {
          assert.equal(forwarded, request);
          return secondResponse;
        },
      },
    });
    assert.equal(second, secondResponse);
  } finally {
    release.resolve(firstResponse);
  }
  assert.equal(await first, firstResponse);
});
