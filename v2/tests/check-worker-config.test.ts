import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkWorkerConfig, parseJsonc } from "../scripts/check-worker-config.ts";
import { WELCOME_EMAIL_FROM } from "../worker/src/email/templates/welcome.ts";

const read = (name: string) => parseJsonc(readFileSync(new URL(`../worker/${name}`, import.meta.url), "utf8"));

describe("check-worker-config", () => {
  it("uses the same per-tenant AWS OIDC issuer settings for production discovery and signing", () => {
    for (const name of ["wrangler.production.jsonc", "wrangler.production-tenant.jsonc"]) {
      const vars = read(name).vars as Record<string, string>;
      assert.equal(vars.WAG_ISSUER_BASE_URL, "https://run.camelai.com/v2");
      assert.equal(vars.WAG_ISSUER_MODE, "tenant");
    }
  });

  it("requires a sender allowlist for a production EMAIL binding", () => {
    const prod = read("wrangler.production.jsonc");
    const tenant = read("wrangler.production-tenant.jsonc");
    const report = checkWorkerConfig("worker/wrangler.production.jsonc", prod);
    assert.ok(report.notes.includes("Product email: EMAIL bound"));
    for (const cfg of [prod, tenant]) {
      const senders = (cfg.send_email as Array<{ name: string; allowed_sender_addresses: string[] }>)
        .find(b => b.name === "EMAIL")!.allowed_sender_addresses;
      assert.ok(senders.includes("no-reply@mail.camelai.com"));
      assert.ok(senders.includes(WELCOME_EMAIL_FROM.email));
    }
    for (const senders of [undefined, [], [""], "no-reply@mail.camelai.com"]) {
      const config = { ...prod, send_email: [{ name: "EMAIL", allowed_sender_addresses: senders }] };
      assert.match(checkWorkerConfig("worker/wrangler.production.jsonc", config).errors.join(), /EMAIL.*allowed_sender_addresses/);
    }
    const missingWelcomeSender = { ...prod, send_email: [{ name: "EMAIL", allowed_sender_addresses: ["no-reply@mail.camelai.com"] }] };
    assert.match(
      checkWorkerConfig("worker/wrangler.production.jsonc", missingWelcomeSender).errors.join(),
      new RegExp(WELCOME_EMAIL_FROM.email),
    );
  });

  it("allows EMAIL_OUTBOX only in the local Worker and test configs", () => {
    const dev = read("wrangler.jsonc");
    for (const value of ["memory", ""]) {
      const config = { ...dev, vars: { ...(dev.vars as object), EMAIL_OUTBOX: value } };
      for (const file of ["worker/wrangler.jsonc", "tests/fixtures/wrangler.json", "/tmp/camelrun-admin-email/wrangler.test.json"]) {
        assert.deepEqual(checkWorkerConfig(file, config).errors, []);
      }
      for (const file of ["worker/wrangler.production.jsonc", "worker/wrangler.pilot.jsonc", "worker/wrangler.chiridion-staging.jsonc",
        "worker/wrangler.production-camelfs.jsonc", "worker/wrangler.production-tenant.jsonc", "self-host/wrangler.jsonc", "custom.jsonc"]) {
        assert.match(checkWorkerConfig(file, config).errors.join(), /EMAIL_OUTBOX/);
      }
      assert.match(checkWorkerConfig("custom.jsonc", { ...dev, env: { staging: config } }).errors.join(), /EMAIL_OUTBOX/);
      assert.match(checkWorkerConfig("worker/wrangler.jsonc", { ...dev, env: { production: config } }).errors.join(), /EMAIL_OUTBOX/);
      assert.match(checkWorkerConfig("worker/wrangler.jsonc", { ...config, name: "camelrun-v2-prod" }).errors.join(), /EMAIL_OUTBOX/);
    }
  });

  it("keeps the Browser Use key out of vars and requires a positive configured price", () => {
    const errors = (vars: object) => checkWorkerConfig("x", { vars }).errors.join();
    assert.match(errors({ BROWSER_USE_API_KEY: "placeholder" }), /BROWSER_USE_API_KEY/);
    for (const price of ["", "0", "-1", "NaN", "Infinity"]) {
      assert.match(errors({ BROWSER_USE_PRICE_PER_HOUR_USD: price }), /BROWSER_USE_PRICE_PER_HOUR_USD/);
    }
    assert.doesNotMatch(errors({ BROWSER_USE_PRICE_PER_HOUR_USD: "0.50" }), /BROWSER_USE/);
  });

  it("passes every checked-in Worker config", () => {
    for (const name of ["wrangler.production.jsonc", "wrangler.pilot.jsonc", "wrangler.chiridion-staging.jsonc", "wrangler.jsonc", "../self-host/wrangler.jsonc"]) {
      const report = checkWorkerConfig(name, read(name));
      assert.deepEqual(report.errors, [], `${name}: ${report.errors.join("; ")}`);
    }
  });

  it("production binds Workers AI on the default gateway, and Kitesurf is its default engine", () => {
    const report = checkWorkerConfig("prod", read("wrangler.production.jsonc"));
    assert.ok(report.notes.some((n) => /Workers AI: bound as AI, gateway "default" \(every account has it/.test(n)), report.notes.join("\n"));
    assert.ok(report.notes.some((n) => /Browser: Cloudflare Browser Run bound as BROWSER, default engine kitesurf/.test(n)), report.notes.join("\n"));
  });

  it("reports the web_search default and refuses an unknown or unworkable one", () => {
    const prod = checkWorkerConfig("prod", read("wrangler.production.jsonc"));
    assert.ok(prod.notes.some((n) => n.startsWith('web_search default: cloudflare-ceramic (WEB_SEARCH_DEFAULT_PROVIDER), Cloudflare Web Search through gateway "default"')), prod.notes.join("\n"));
    const dev = checkWorkerConfig("dev", read("wrangler.jsonc"));
    assert.ok(dev.notes.some((n) => /search_not_configured until AI is bound/.test(n)), dev.notes.join("\n"));
    assert.match(checkWorkerConfig("x", { vars: { WEB_SEARCH_DEFAULT_PROVIDER: "google" } }).errors.join(";"), /not one of/);
    assert.match(checkWorkerConfig("x", { vars: { WEB_SEARCH_DEFAULT_PROVIDER: "cloudflare-exa" } }).errors.join(";"), /needs the AI binding/);
    assert.match(checkWorkerConfig("x", { browser: { binding: "BROWSER" }, vars: { BROWSER_DEFAULT_ENGINE: "firefox" } }).errors.join(";"), /BROWSER_DEFAULT_ENGINE/);
    const sessions = checkWorkerConfig("x", { account_id: "acct1", browser: { binding: "BROWSER" } });
    assert.ok(sessions.notes.some((n) => /Kitesurf sessions require BROWSER_RUN_ACCOUNT_ID .* and secret BROWSER_RUN_API_TOKEN/.test(n)), sessions.notes.join("\n"));
    assert.match(checkWorkerConfig("x", { browser: { binding: "BROWSER" }, vars: { BROWSER_RUN_API_TOKEN: "t" } }).errors.join(";"), /set it as a secret/);
    assert.match(checkWorkerConfig("x", { account_id: "acct1", browser: { binding: "BROWSER" }, vars: { BROWSER_RUN_ACCOUNT_ID: "other" } }).errors.join(";"), /another account/);
    assert.ok(checkWorkerConfig("x", { vars: { WEB_SEARCH_DEFAULT_PROVIDER: "brave" } }).notes.some((n) => /needs secret BRAVE_SEARCH_API_KEY/.test(n)));
  });

  it("reports channels: production has CHANNEL_DO and no email yet, and half an email config is an error", () => {
    const prod = checkWorkerConfig("prod", read("wrangler.production.jsonc"));
    assert.ok(prod.notes.some((n) => /^Channels: CHANNEL_DO bound/.test(n)), prod.notes.join("\n"));
    assert.ok(prod.notes.some((n) => /Email channels: not configured .* 503 channel_email_not_configured/.test(n)), prod.notes.join("\n"));
    const dev = checkWorkerConfig("dev", read("wrangler.jsonc"));
    assert.ok(dev.notes.some((n) => /Email channels: receive on agents\.localhost/.test(n)), dev.notes.join("\n"));
    assert.match(checkWorkerConfig("x", { send_email: [{ name: "CHANNEL_EMAIL" }], vars: {} }).errors.join(";"), /only the binding/);
    assert.match(checkWorkerConfig("x", { vars: { CHANNEL_EMAIL_DOMAIN: "a.example" } }).errors.join(";"), /only the domain/);
    assert.match(checkWorkerConfig("x", { vars: { CHANNEL_TELEGRAM_API_URL: "http://127.0.0.1:1" } }).errors.join(";"), /test-only/);
  });

  it("uses CF_AI_GATEWAY_ID when it is set, else the default gateway", () => {
    const taskDo = { durable_objects: { bindings: [{ name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" }] } };
    assert.deepEqual(checkWorkerConfig("x", { ai: { binding: "AI" }, ...taskDo, vars: { DURABLE_TASK_ENGINE: "durable_object" } }).errors, []);
    assert.ok(checkWorkerConfig("x", { ai: { binding: "AI" }, vars: { CF_AI_GATEWAY_ID: "mine" } }).notes.some((n) => /gateway "mine" \(CF_AI_GATEWAY_ID/.test(n)));
  });

  it("requires one durable-task engine, chosen explicitly: Workflows in the Cloudflare configs, DurableTaskDO in self-host", () => {
    for (const name of ["wrangler.production.jsonc", "wrangler.pilot.jsonc", "wrangler.chiridion-staging.jsonc", "wrangler.example.jsonc", "wrangler.jsonc"]) {
      assert.ok(checkWorkerConfig(name, read(name)).notes.some((n) => n.startsWith("Durable tasks: Cloudflare Workflows")), name);
    }
    for (const name of ["../self-host/wrangler.jsonc", "../self-host/wrangler.celld.jsonc"]) {
      assert.ok(checkWorkerConfig(name, read(name)).notes.some((n) => n.startsWith("Durable tasks: camelRun's durable_object engine")), name);
    }
    const errors = (config: Record<string, unknown>) => checkWorkerConfig("x", config).errors.join(";");
    assert.match(errors({ vars: {} }), /DURABLE_TASK_ENGINE is not set/);
    assert.match(errors({ vars: { DURABLE_TASK_ENGINE: "inline" } }), /not cloudflare_workflows or durable_object/);
    assert.match(errors({ vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows" } }), /AGENT_DELETION_WORKFLOW is not bound/);
    assert.match(errors({ vars: { DURABLE_TASK_ENGINE: "durable_object" } }), /DURABLE_TASK_DO \(DurableTaskDO\) is not bound/);
    assert.match(
      errors({ vars: { DURABLE_TASK_ENGINE: "durable_object" }, durable_objects: { bindings: [{ name: "DURABLE_TASK_DO" }] }, workflows: [{ binding: "AGENT_DELETION_WORKFLOW" }] }),
      /Workflows are bound too \(AGENT_DELETION_WORKFLOW\)/,
    );
  });

  it("parses JSONC comments and trailing commas without touching strings", () => {
    assert.deepEqual(parseJsonc('{ // c\n "a": "http://x//y", /* b */ "b": [1,], }'), { a: "http://x//y", b: [1] });
  });
});
