import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { browserCostUsd, normalizeBrowserConfig, type BrowserUsage } from "../worker/src/browser.ts";
import { browserUseClient, browserUseDriver } from "../worker/src/browser-session/providers/browser-use.ts";
import { BrowserSessionManager, SESSION_LIMITS, type SessionBill, type SessionManagerHost } from "../worker/src/browser-session/manager.ts";
import { executeSessionTool } from "../worker/src/browser-session/tools.ts";
import { parseProviderUpsertBody } from "../worker/src/providers.ts";
import { FakeBrowser } from "./helpers/fake-browser.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const ctx = { runId: "run", callId: "call" };
const viewport = { width: 1440, height: 900 };
const url = "https://app.test/";
const id = "ea910131-8166-4452-940a-e197c21b6435";
const endpoint = "https://api.browser-use.com/api/v4/browsers";
const session = { id, status: "active", cdpUrl: "wss://cdp.test/connect?token=signed-value", liveUrl: "https://view.test/watch?jwt=eyJfakeheader.testpayload.testsignature" };
const platform = { BROWSER_USE_API_KEY: "platform-placeholder", BROWSER_USE_PRICE_PER_HOUR_USD: "0.6" };
const tenant = { apiKey: "tenant-placeholder" };

describe("Browser Use v4", () => {
  it("validates agent settings, restrictions and key records", () => {
    const config = { provider: "browser-use", proxyCountryCode: null, profileId: "p", solveCaptchas: false, enableRecording: true, timeoutMinutes: 240 };
    assert.deepEqual(normalizeBrowserConfig(config), config);
    for (const invalid of [{ provider: "cdp" }, { engine: "kitesurf" }, { proxyCountryCode: "USA" }, { proxyCountryCode: "US" },
      { profileId: "" }, { solveCaptchas: "yes" }, { enableRecording: 1 }, ...[0, 1.5, 241].map(timeoutMinutes => ({ timeoutMinutes }))]) {
      assert.throws(() => normalizeBrowserConfig({ ...config, ...invalid }), { code: "invalid_request" });
    }
    for (const input of [{}, { headers: { x: "y" } }, { ...tenant, baseUrl: "https://other.test" }]) {
      assert.throws(() => parseProviderUpsertBody("browser-use", input), { code: "invalid_request" });
    }
  });

  it("maps errors without upstream text, accepts repeated stop and refuses lost sessions", async () => {
    for (const [status, code] of [[401, "browser_provider_not_configured"], [402, "browser_provider_billing"], [403, "browser_provider_forbidden"],
      [404, "invalid_request"], [422, "invalid_request"], [429, "browser_session_limit"], [503, "browser_session_unavailable"]] as const) {
      const client = browserUseClient(tenant.apiKey, async () => new Response(tenant.apiKey + session.cdpUrl, { status }));
      await assert.rejects(client.create({}, viewport), (err: Error & { code?: string }) => {
        assert.equal(err.code, code);
        assert.doesNotMatch(String(err), /placeholder|signed-value/);
        return true;
      });
    }
    for (const status of [404, 409, 410, 422]) {
      await browserUseClient("fake", async () => new Response("already stopped", { status })).stop(id);
    }
    for (const response of [new Response(null, { status: 404 }), Response.json({ id, status: "stopped" })]) {
      await assert.rejects(browserUseClient("fake", async () => response).get(id), { code: "browser_session_lost" });
    }
  });

  it("requires a key, explicit platform rate, and BYOK in a scope or with a vendor profile", async () => {
    for (const env of [{}, { BROWSER_USE_API_KEY: "placeholder" }, { ...platform, BROWSER_USE_PRICE_PER_HOUR_USD: "0" }]) {
      await assert.rejects(browserUseDriver(env, {}, null, async () => null), { code: "browser_provider_not_configured" });
    }
    await assert.rejects(browserUseDriver(platform, {}, "scope", async () => null), { code: "browser_provider_not_configured" });
    await assert.rejects(browserUseDriver(platform, { profileId: "other" }, null, async () => null), { code: "invalid_request" });
    await assert.rejects(browserUseDriver(platform, {}, null, async () => { throw Error("lookup"); }), { code: "browser_provider_lookup_failed" });
  });
});

function harness(byok = true, maxSessions = 1) {
  const browser = new FakeBrowser({ persistent: true, pages: {
    [url]: { title: "Home", elements: [{ role: "textbox", name: "Name", ref: true, type: "text" }], console: ["tenant-placeholder signed-value"] },
  } });
  const sql = nodeSqlStorage();
  const calls: string[] = [];
  const created = new Set<string>();
  const usage: Array<{ usage: BrowserUsage; bill: SessionBill }> = [];
  const scopes: Array<string | null> = [];
  const h = {
    now: Date.now(), timeout: Number(SESSION_LIMITS.maxLifetimeMs), failStop: false, failSocket: false, stopped: false, admits: 0,
    scope: byok ? "team" : null, rate: "0.6", body: {} as { metadata: { camelRunCreationId: string } }, byok,
    settled: false, onPost: async () => {}, onGet: async () => {}, visible: true, finishedAt: "", failRead: false, alarm: 0,
    calls, usage, scopes, browser, remoteId: id, onPatch: async () => {},
  };
  const host: SessionManagerHost = {
    sql, env: { VAULT_SECRET: "browser-use-test-vault-secret-32bytes", BROWSER: undefined as never },
    now: () => h.now,
    settings: () => ({ provider: "browser-use", maxSessions, solveCaptchas: false, enableRecording: true,
      timeoutMinutes: 240, proxyCountryCode: "us", ...(byok ? { profileId: "default" } : {}) }),
    driver: async (provider, engine, state, options) => {
      assert.equal(provider, "browser-use");
      assert.equal(engine, "chromium");
      return browserUseDriver({ ...platform, BROWSER_USE_PRICE_PER_HOUR_USD: h.rate }, options ?? {}, h.scope, async scope => {
        scopes.push(scope);
        return h.byok ? tenant : null;
      }, state, {
        transport: async (input, init) => {
          const method = init!.method!;
          calls.push(method);
          const query = new URL(String(input)).searchParams;
          if (query.has("metadata")) {
            assert.equal(method, "GET");
            assert.equal(query.get("metadata"), "camelRunCreationId=" + h.body.metadata.camelRunCreationId);
            return Response.json({ items: h.visible ? [{ ...session, metadata: h.body.metadata }] : [] });
          }
          const id = method === "POST" ? h.remoteId : new URL(String(input)).pathname.split("/").pop()!;
          if (method === "POST") created.add(id);
          else assert.ok(created.has(id));
          assert.equal(String(input), method === "POST" ? endpoint : endpoint + "/" + id);
          assert.equal(init?.redirect, "error");
          const headers = new Headers(init?.headers);
          assert.equal(headers.get("authorization"), null);
          assert.ok(headers.get("x-browser-use-api-key") === (byok ? tenant.apiKey : platform.BROWSER_USE_API_KEY));
          if (method === "PATCH") {
            assert.deepEqual(JSON.parse(String(init?.body)), { action: "stop" });
            await h.onPatch();
            if (h.failStop && h.finishedAt) throw Error("lost stop response");
            if (h.failStop) return new Response(null, { status: 503 });
            if (h.stopped && h.finishedAt) return new Response("already stopped", { status: 409 });
            return Response.json({ id, status: "stopped", finishedAt: h.finishedAt || new Date(h.now).toISOString(), browserCost: "0.073", proxyUsedMb: "2.55" });
          }
          if (method === "POST") {
            h.body = JSON.parse(String(init?.body));
            await h.onPost();
          } else await h.onGet();
          if (method === "GET" && h.failRead) throw Error("offline");
          return Response.json({ ...session, id, ...(h.stopped ? { status: "stopped", finishedAt: h.finishedAt } : {}),
            timeoutAt: new Date(h.now + h.timeout).toISOString() }, { status: method === "POST" ? 201 : 200 });
        },
        openSocket: async (ep) => {
          assert.ok(ep.url === session.cdpUrl && !ep.headers);
          if (h.failSocket) throw Error(ep.url + tenant.apiKey);
          return browser.socket();
        },
      });
    },
    tenantSessions: { acquire: async () => assert.fail(), release: async () => assert.fail() },
    credentialRecord: async () => null, scheduleReap: async at => { h.alarm = at; },
    usageIdentity: () => h.settled ? null : { actor: "opener" },
    isRunSettled: () => h.settled,
    admitPaidBrowser: async () => { h.admits++; },
    onUsage: (u, _, bill) => void usage.push({ usage: u, bill }),
    readWorkspaceFile: async () => assert.fail(), writeWorkspaceFile: async () => assert.fail(),
  };
  return { h, manager: new BrowserSessionManager(host), restart: () => new BrowserSessionManager(host) };
}

describe("Browser Use sessions", () => {
  it("opens with overrides, acts, disconnects, resumes by id and stops once at BYOK wall time", async () => {
    const { h, manager } = harness();
    const opened = await executeSessionTool(manager, "browser_open", {
      name: "s", url, viewport, profile: "local", profileId: "remote", proxyCountryCode: null, mobile: true, userAgent: "unsupported",
    }, ctx);
    assert.match(JSON.stringify(opened), /Only the screen size/);
    assert.ok(h.body.metadata.camelRunCreationId);
    assert.deepEqual(h.body, { metadata: h.body.metadata, profileId: "remote", proxyCountryCode: null, timeout: 240, solveCaptchas: false, enableRecording: true,
      browserScreenWidth: 1440, browserScreenHeight: 900, allowResizing: false });
    assert.ok(!h.browser.commands.some(c => c.method.startsWith("Emulation.")));
    assert.doesNotMatch(JSON.stringify([manager.store.get("s"), opened, await manager.console("s", ctx, {})]), /placeholder|signed-value|view.test/);
    h.now += 500;
    await manager.type("s", ctx, { ref: "e1", text: "Ada" });
    await manager.onRunSettled(ctx.runId);
    assert.equal(h.browser.openConnections, 0);
    h.scope = "other";
    const snap = await manager.snapshot("s", { ...ctx, runId: "next" }, {});
    assert.match(snap.notes.join(), /resumed/);
    assert.match(snap.body!, /Ada/);
    assert.ok((await manager.liveView("s", ctx, {})).summary.includes(session.liveUrl));
    assert.deepEqual(h.scopes, ["team", "team"]);
    h.now += 69_500;
    await manager.closeByTool("s", {}, ctx.runId);
    assert.deepEqual(h.calls, ["POST", "GET", "PATCH"]);
    assert.equal(h.admits, 0);
    assert.equal(h.usage[0]!.usage.billing, "tenant");
    assert.equal(h.usage[0]!.usage.browserMsUsed, 70_000);
    assert.equal(h.usage[0]!.bill.usdPerHour, 0);
    assert.deepEqual(h.usage[0]!.bill.providerUsage, { providerSessionId: id, proxyCountryCode: null, browserCost: "0.073", proxyUsedMb: "2.55" });
    assert.equal(manager.list().profiles.length, 1);
  });

  for (const reason of ["idle", "max_lifetime", "run_end", "agent_delete"]) {
    it("stops exactly once on " + reason, async () => {
      const { h, manager } = harness();
      await manager.open({ name: "s", ephemeral: reason === "run_end" }, ctx);
      if (reason === "agent_delete") await manager.closeAll("agent_deleted");
      else if (reason === "run_end") await manager.onRunSettled(ctx.runId);
      else {
        h.now += reason === "idle" ? SESSION_LIMITS.defaultIdleMs : SESSION_LIMITS.maxLifetimeMs;
        await manager.reap();
      }
      await manager.reap();
      assert.deepEqual(h.calls, ["POST", "PATCH"]);
      assert.deepEqual(h.usage.map(u => u.bill.closedBy), [reason]);
    });
  }

  it("reserves an agent slot during acquisition and retries an owed stop after restart at the captured platform rate", async () => {
    const { h, manager, restart } = harness(false);
    const opening = manager.open({ name: "s" }, ctx);
    await assert.rejects(manager.open({ name: "extra" }, ctx), { code: "browser_session_limit" });
    await opening;
    assert.equal(h.admits, 1);
    h.failStop = true;
    h.now += 60_000;
    await manager.closeByTool("s", {}, ctx.runId);
    assert.equal(h.usage.length, 0);
    assert.doesNotMatch(JSON.stringify(manager.store.getPendingBill("s")), /placeholder|signed-value|view.test/);
    h.byok = true;
    h.rate = "99";
    h.failStop = false;
    h.now += SESSION_LIMITS.pendingBillRetryMs;
    const after = restart();
    await after.reap();
    await after.reap();
    assert.deepEqual(h.calls, ["POST", "PATCH", "GET", "PATCH"]);
    assert.equal(h.usage.length, 1);
    const { usage, bill } = h.usage[0]!;
    assert.equal(usage.billing, "platform");
    assert.equal(bill.usdPerHour, 0.6);
    assert.equal(browserCostUsd(usage.engine, usage.browserMsUsed!, bill.usdPerHour), 0.015);
    assert.equal(after.store.getPendingBill("s"), null);
  });

  for (const delayed of [false, true]) {
    it("recovers a lost POST response " + (delayed ? "after restart" : "immediately"), async () => {
      const { h, manager, restart } = harness();
      h.visible = !delayed;
      let pending: { id: string }[] = [];
      h.onPost = async () => {
        pending = restart().store.duePendingCreates(h.alarm);
        throw Error("connection lost");
      };
      await assert.rejects(manager.open({ name: "s" }, ctx), { code: "browser_session_unavailable" });
      assert.deepEqual(pending.map(p => p.id), [h.body.metadata.camelRunCreationId]);
      assert.doesNotMatch(JSON.stringify(pending), /placeholder|signed-value|view.test/);
      if (delayed) {
        assert.deepEqual(h.calls, ["POST", "GET"]);
        h.scope = "other";
        h.visible = true;
        h.now = h.alarm;
        await restart().reap();
        assert.deepEqual(h.scopes, ["team", "team"]);
      }
      assert.deepEqual(h.calls, delayed ? ["POST", "GET", "GET", "PATCH"] : ["POST", "GET", "PATCH"]);
      assert.equal(manager.store.nextDueAt(), null);
      assert.equal(h.usage.length, 0);
    });
  }

  for (const signal of ["settlement", "terminal status"]) {
    it("stops and bills a late ephemeral acquire on " + signal, async () => {
      const { h, manager } = harness(false);
      h.onPost = async () => {
        if (signal === "settlement") await manager.onRunSettled(ctx.runId);
        h.settled = true;
        h.now += 5_000;
      };
      await assert.rejects(manager.open({ name: "s", ephemeral: true, profile: "local" }, ctx), { code: "browser_session_closed" });
      await manager.reap();
      assert.deepEqual(h.calls, ["POST", "PATCH"]);
      assert.equal(h.browser.commands.length, 0);
      assert.equal(manager.store.get("s")?.closeReason, "run_ended");
      assert.equal(h.usage[0]?.bill.identity?.actor, "opener");
      assert.deepEqual(h.usage.map(({ usage, bill }) => [usage.browserMsUsed, bill.closedBy, bill.ownerRunId]), [[5_000, "run_end", ctx.runId]]);
    });
  }

  for (const source of ["GET", "PATCH"]) {
    it("bills a lost stop response through finishedAt from " + source, async () => {
      const { h, manager, restart } = harness(false);
      await manager.open({ name: "s" }, ctx);
      h.now += 12_000;
      h.finishedAt = new Date(h.now).toISOString();
      h.failStop = h.failRead = true;
      await manager.close("s", "closed_by_agent");
      assert.equal(h.usage.length, 0);
      h.now += SESSION_LIMITS.pendingBillRetryMs;
      h.failStop = h.failRead = false;
      h.stopped = source === "GET";
      await restart().reap();
      await restart().reap();
      assert.deepEqual(h.usage.map(u => u.usage.browserMsUsed), [12_000]);
    });
  }

  for (const expires of [false, true]) {
    it("holds an already-stopped bill after GET fails until " + (expires ? "expiry" : "recovery"), async () => {
      const { h, manager, restart } = harness(false);
      const expiry = h.now + h.timeout;
      await manager.open({ name: "s" }, ctx);
      h.now += 12_000;
      h.finishedAt = new Date(h.now + 500).toISOString();
      h.failStop = h.failRead = true;
      await manager.close("s", "closed_by_agent");
      h.failStop = false;
      h.stopped = true;
      h.now += SESSION_LIMITS.pendingBillRetryMs;
      const next = await restart().reap();
      assert.deepEqual(h.calls, ["POST", "PATCH", "GET", "PATCH", "GET"]);
      assert.equal(h.usage.length, 0);
      assert.ok(manager.store.getPendingBill("s"));
      assert.equal(next, h.now + SESSION_LIMITS.pendingBillRetryMs);
      h.now = expires ? expiry : next!;
      h.failRead = expires;
      await restart().reap();
      await restart().reap();
      assert.deepEqual(h.usage.map(u => u.usage.browserMsUsed), [expires ? 12_000 : 12_500]);
      assert.equal(manager.store.getPendingBill("s"), null);
    });
  }

  for (const [reason, ephemeral] of [["max_lifetime", true], ["run_end", true], ["run_end", false]] as const) {
    it(`leaves a replacement connected when a name is reused during ${reason} (ephemeral=${ephemeral})`, async () => {
      const { h, manager } = harness(false, 2);
      for (const name of ["a", "b"]) {
        h.remoteId = name;
        await manager.open({ name, ephemeral: name === "a" || ephemeral }, ctx);
        h.now += 1_000;
      }
      if (reason === "max_lifetime") h.now += SESSION_LIMITS.maxLifetimeMs;
      h.onPatch = async () => {
        h.onPatch = async () => {};
        await manager.close("b", "closed_by_agent");
        h.remoteId = "replacement";
        await manager.open({ name: "b", ephemeral: false }, { ...ctx, runId: "next" });
      };
      if (reason === "run_end") await manager.onRunSettled(ctx.runId);
      else await manager.reap();
      assert.deepEqual(h.calls, ["POST", "POST", "PATCH", "PATCH", "POST"]);
      assert.equal(h.browser.openConnections, 1);
      assert.equal(manager.store.get("b")?.remoteId, "replacement");
      assert.equal(manager.store.get("b")?.status, "open");
      assert.deepEqual(h.usage.map(({ bill }) => [bill.providerUsage?.providerSessionId, bill.closedBy]), [
        ["b", "close"], ["a", reason],
      ]);
    });
  }

  it("closes a successful stale reconnect without installing it over a replacement", async () => {
    const { h, manager, restart } = harness();
    await manager.open({ name: "s" }, ctx);
    await manager.onRunSettled(ctx.runId);
    const other = restart();
    h.onGet = async () => {
      await other.close("s", "closed_by_agent");
      await other.open({ name: "s" }, ctx);
    };
    await assert.rejects(manager.snapshot("s", ctx, {}), { code: "browser_session_closed" });
    assert.equal(h.browser.connections, 3);
    assert.equal(h.browser.openConnections, 1);
    assert.equal(manager.store.get("s")?.connectedSince, h.now);
    assert.deepEqual(h.calls, ["POST", "GET", "PATCH", "POST"]);
  });

  it("ignores a lost reconnect after the same name, run, timestamp and remote id are reused", async () => {
    const { h, manager, restart } = harness();
    await manager.open({ name: "s" }, ctx);
    await manager.onRunSettled(ctx.runId);
    const other = restart();
    const original = manager.store.get("s")!.instanceId;
    h.onGet = async () => {
      await other.close("s", "closed_by_agent");
      await other.open({ name: "s" }, ctx);
      h.stopped = true;
    };
    await assert.rejects(manager.snapshot("s", ctx, {}), { code: "browser_session_lost" });
    assert.notEqual(manager.store.get("s")?.instanceId, original);
    assert.equal(manager.store.get("s")?.status, "open");
    assert.deepEqual(h.calls, ["POST", "GET", "PATCH", "POST"]);
  });

  it("skips a stale stop when another pending session reopens and closes during the alarm", async () => {
    const { h, manager } = harness(false);
    h.failStop = true;
    for (const name of ["a", "b"]) {
      h.remoteId = name;
      await manager.open({ name }, ctx);
      h.now += 1_000;
      await manager.close(name, "closed_by_agent");
    }
    h.now += SESSION_LIMITS.pendingBillRetryMs;
    h.failStop = false;
    const [, second] = manager.store.duePendingBills(h.now);
    const name = second!.sessionId;
    // While the first PATCH is in flight, reopening the second name settles its old stop.
    h.onPatch = async () => {
      h.onPatch = async () => {};
      h.remoteId = "replacement";
      await manager.open({ name }, ctx);
      h.failStop = true;
      await manager.close(name, "closed_by_agent");
      h.failStop = false;
    };
    await manager.reap();
    const billed = () => h.usage.map(u => u.bill.providerUsage?.providerSessionId).sort();
    assert.deepEqual(billed(), ["a", "b"]);
    assert.equal(manager.store.get(name)?.remoteId, "replacement");
    assert.ok(manager.store.getPendingBill(name));
    h.now += SESSION_LIMITS.pendingBillRetryMs;
    await manager.reap();
    assert.deepEqual(billed(), ["a", "b", "replacement"]);
    assert.equal(manager.store.getPendingBill(name), null);
  });

  it("stops after a failed connect without exposing signed endpoints", async () => {
    const { h, manager } = harness();
    h.failSocket = true;
    await assert.rejects(manager.open({}, ctx), (err: Error) => {
      assert.doesNotMatch(String(err), /placeholder|signed-value/);
      return /browser_cdp_connect_failed/.test(String(err));
    });
    assert.deepEqual(h.calls, ["POST", "PATCH"]);
  });

  it("schedules a shorter provider timeout, caps the bill and rejects calls after expiration", async () => {
    const { h, manager } = harness(false);
    h.timeout = 60_000;
    await manager.open({ name: "s" }, ctx);
    assert.equal(manager.store.nextDueAt(SESSION_LIMITS.maxLifetimeMs), h.now + h.timeout);
    h.now += 70_000;
    await assert.rejects(manager.snapshot("s", ctx, {}), { code: "browser_session_expired" });
    assert.equal(h.usage[0]!.usage.browserMsUsed, 60_000);
    assert.deepEqual(h.calls, ["POST", "PATCH"]);
  });

  it("keeps an agent deletion retryable while the remote stop is owed", async () => {
    const { h, manager, restart } = harness();
    await manager.open({ name: "s" }, ctx);
    h.failStop = true;
    await assert.rejects(manager.closeAll("agent_deleted"), { code: "browser_session_unavailable" });
    assert.equal(h.usage.length, 0);
    h.failStop = false;
    await restart().closeAll("agent_deleted");
    assert.deepEqual(h.usage.map(u => u.bill.closedBy), ["agent_delete"]);
  });

  it("never replaces a stopped browser on reconnect", async () => {
    const { h, manager } = harness();
    await manager.open({ name: "s" }, ctx);
    await manager.onRunSettled(ctx.runId);
    h.stopped = true;
    await assert.rejects(manager.snapshot("s", ctx, {}), { code: "browser_session_lost" });
    assert.deepEqual(h.calls, ["POST", "GET", "PATCH"]);
    assert.equal(manager.store.get("s")?.status, "closed");
  });
});
