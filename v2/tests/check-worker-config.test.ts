import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkWorkerConfig, parseJsonc } from "../scripts/check-worker-config.ts";

const read = (name: string) => parseJsonc(readFileSync(new URL(`../worker/${name}`, import.meta.url), "utf8"));

describe("check-worker-config", () => {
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
    assert.deepEqual(checkWorkerConfig("x", { ai: { binding: "AI" }, vars: {} }).errors, []);
    assert.ok(checkWorkerConfig("x", { ai: { binding: "AI" }, vars: { CF_AI_GATEWAY_ID: "mine" } }).notes.some((n) => /gateway "mine" \(CF_AI_GATEWAY_ID/.test(n)));
  });

  it("parses JSONC comments and trailing commas without touching strings", () => {
    assert.deepEqual(parseJsonc('{ // c\n "a": "http://x//y", /* b */ "b": [1,], }'), { a: "http://x//y", b: [1] });
  });
});
