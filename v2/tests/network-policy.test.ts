import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hostMatches,
  normalizeNetworkPolicy,
  PACKAGE_MANAGER_HOSTS,
  sandboxAllowedHosts,
  sandboxNetworkKey,
  urlHostAllowed,
} from "../worker/src/lib/network-policy.ts";
import { executeWebFetch } from "../worker/src/pi/tool-guards.ts";
import { ApiError } from "../worker/src/types.ts";

describe("network policy", () => {
  it("normalizes host patterns and refuses anything that is not a host name", () => {
    assert.deepEqual(normalizeNetworkPolicy({ allowedHosts: ["API.Example.com.", "*.example.org", "api.example.com"] }), {
      allowedHosts: ["*.example.org", "api.example.com"],
    });
    assert.deepEqual(normalizeNetworkPolicy({ allowedHosts: [], packageManagers: true }), { allowedHosts: [], packageManagers: true });
    assert.equal(normalizeNetworkPolicy(null), null);
    for (const bad of ["https://example.com", "example.com:443", "example.com/path", "10.0.0.1", "localhost", "com", "*", "*.com", "ex ample.com", 7]) {
      assert.throws(() => normalizeNetworkPolicy({ allowedHosts: [bad] }), (err: unknown) => err instanceof ApiError && err.status === 400, String(bad));
    }
    assert.throws(() => normalizeNetworkPolicy({ allowedHosts: [], mode: "open" }), /not a network policy field/);
    assert.throws(() => normalizeNetworkPolicy({ allowedHosts: Array.from({ length: 257 }, (_, i) => `h${i}.example.com`) }));
    assert.throws(() => normalizeNetworkPolicy("example.com"));
  });

  it("matches exact hosts exactly and wildcards on subdomains only", () => {
    const patterns = ["example.com", "*.docs.example.org"];
    assert.ok(hostMatches("example.com", patterns));
    assert.ok(hostMatches("EXAMPLE.com.", patterns));
    assert.ok(!hostMatches("www.example.com", patterns), "an exact host does not cover subdomains");
    assert.ok(!hostMatches("evilexample.com", patterns));
    assert.ok(hostMatches("a.docs.example.org", patterns));
    assert.ok(hostMatches("a.b.docs.example.org", patterns));
    assert.ok(!hostMatches("docs.example.org", patterns), "a wildcard does not cover its own apex");
    assert.ok(!hostMatches("xdocs.example.org", patterns));
    assert.ok(!hostMatches("", patterns));
    assert.ok(!hostMatches("example.com", []));
    assert.ok(urlHostAllowed("https://example.com/a?b", { allowedHosts: patterns }));
    assert.ok(!urlHostAllowed("https://example.com.evil.net/", { allowedHosts: patterns }));
    assert.ok(!urlHostAllowed("not a url", { allowedHosts: patterns }));
  });

  it("adds the package-manager hosts to the sandbox only when asked, and keys VMs by the sandbox policy", () => {
    assert.ok(PACKAGE_MANAGER_HOSTS.includes("registry.npmjs.org") && PACKAGE_MANAGER_HOSTS.includes("pypi.org"));
    assert.deepEqual(sandboxAllowedHosts({ allowedHosts: ["api.example.com"] }), ["api.example.com"]);
    const withPm = sandboxAllowedHosts({ allowedHosts: ["api.example.com"], packageManagers: true });
    assert.ok(withPm.includes("files.pythonhosted.org") && withPm.includes("api.example.com"));
    assert.equal(sandboxNetworkKey(undefined), "");
    assert.equal(sandboxNetworkKey(null), "");
    assert.equal(sandboxNetworkKey({ allowedHosts: [] }), "limited:");
    assert.notEqual(sandboxNetworkKey({ allowedHosts: ["a.example.com"] }), sandboxNetworkKey({ allowedHosts: ["b.example.com"] }));
    assert.notEqual(sandboxNetworkKey({ allowedHosts: [] }), sandboxNetworkKey({ allowedHosts: [], packageManagers: true }));
  });
});

describe("web_fetch under a network policy", () => {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url === "https://api.example.com/redirect") {
      return new Response(null, { status: 302, headers: { location: "https://other.example.net/" } });
    }
    return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
  }) as typeof fetch;
  const network = { allowedHosts: ["api.example.com"] };

  it("fetches an allowed host", async () => {
    calls.length = 0;
    const out = await executeWebFetch({ url: "https://api.example.com/x" }, { fetcher: fetcher as never, network });
    assert.equal(out.status, 200);
    assert.equal(out.body, "hello");
  });

  it("refuses another host before any request", async () => {
    calls.length = 0;
    await assert.rejects(
      executeWebFetch({ url: "https://example.com/" }, { fetcher: fetcher as never, network }),
      (err: unknown) => err instanceof ApiError && err.code === "url_not_allowed" && /example\.com is not in this agent's allowed hosts/.test(err.message),
    );
    assert.deepEqual(calls, []);
  });

  it("refuses a redirect that leaves the allowed hosts", async () => {
    calls.length = 0;
    await assert.rejects(
      executeWebFetch({ url: "https://api.example.com/redirect" }, { fetcher: fetcher as never, network }),
      (err: unknown) => err instanceof ApiError && err.code === "url_not_allowed",
    );
    assert.deepEqual(calls, ["https://api.example.com/redirect"], "the off-list hop is never requested");
  });

  it("with no allowed host fetches nothing; without a policy is unchanged", async () => {
    calls.length = 0;
    await assert.rejects(executeWebFetch({ url: "https://api.example.com/x" }, { fetcher: fetcher as never, network: { allowedHosts: [] } }));
    assert.deepEqual(calls, []);
    const open = await executeWebFetch({ url: "https://example.com/" }, { fetcher: fetcher as never });
    assert.equal(open.status, 200);
  });
});
