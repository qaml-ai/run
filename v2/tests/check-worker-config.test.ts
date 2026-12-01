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

  it("production binds Workers AI with a gateway id", () => {
    const report = checkWorkerConfig("prod", read("wrangler.production.jsonc"));
    assert.ok(report.notes.some((n) => /Workers AI: bound as AI, gateway "camelrun-v2"/.test(n)), report.notes.join("\n"));
  });

  it("reports the web_search default and refuses an unknown or unworkable one", () => {
    const prod = checkWorkerConfig("prod", read("wrangler.production.jsonc"));
    assert.ok(prod.notes.some((n) => n.startsWith('web_search default: cloudflare-ceramic (WEB_SEARCH_DEFAULT_PROVIDER), Cloudflare Web Search through gateway "camelrun-v2"')), prod.notes.join("\n"));
    const dev = checkWorkerConfig("dev", read("wrangler.jsonc"));
    assert.ok(dev.notes.some((n) => /search_not_configured until AI is bound/.test(n)), dev.notes.join("\n"));
    assert.match(checkWorkerConfig("x", { vars: { WEB_SEARCH_DEFAULT_PROVIDER: "google" } }).errors.join(";"), /not one of/);
    assert.match(checkWorkerConfig("x", { vars: { WEB_SEARCH_DEFAULT_PROVIDER: "cloudflare-exa" } }).errors.join(";"), /needs the AI binding/);
    assert.ok(checkWorkerConfig("x", { vars: { WEB_SEARCH_DEFAULT_PROVIDER: "brave" } }).notes.some((n) => /needs secret BRAVE_SEARCH_API_KEY/.test(n)));
  });

  it("refuses the AI binding without CF_AI_GATEWAY_ID", () => {
    const report = checkWorkerConfig("x", { ai: { binding: "AI" }, vars: {} });
    assert.match(report.errors.join(";"), /CF_AI_GATEWAY_ID/);
  });

  it("parses JSONC comments and trailing commas without touching strings", () => {
    assert.deepEqual(parseJsonc('{ // c\n "a": "http://x//y", /* b */ "b": [1,], }'), { a: "http://x//y", b: [1] });
  });
});
