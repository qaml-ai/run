/**
 * Durable Object transfers between camelrun-v2-prod and its split Workers (`camelrun-v2-prod-camelfs` and
 * `camelrun-v2-prod-tenant`; docs/operations/do-script-split-runbook.md, docs/operations/tenant-do-split-runbook.md):
 * the committed configs are the end state, each deploy's config is derived by scripts/do-split-configs.mjs, and
 * scripts/check-worker-config.ts keeps the pairs consistent.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkCamelfsPair, checkTenantPair, checkWorkerConfig, isCamelfsScript, isTenantScript, parseJsonc } from "../scripts/check-worker-config.ts";
import { checkEndState, rebindPeerConfig, stepConfig } from "../scripts/do-split-configs.mjs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const read = (name: string) => parseJsonc(readFileSync(join(import.meta.dirname, "../worker", name), "utf8")) as Record<string, any>;
const main = read("wrangler.production.jsonc");
const camelfs = read("wrangler.production-camelfs.jsonc");
const tenant = read("wrangler.production-tenant.jsonc");
const CAMELFS_MOVED = ["CamelfsLineageDO", "CamelfsContainerDO"];
const TENANT_MOVED = ["TenantDO", "SignupGuardDO"];
type Binding = { name: string; class_name: string; script_name?: string };
const bindings = (c: Record<string, any>): Binding[] => c.durable_objects?.bindings ?? [];
const binding = (c: Record<string, any>, cls: string) => bindings(c).find((b) => b.class_name === cls);
const app = (c: Record<string, any>) => (c.containers ?? []).find((x: { class_name?: string }) => x.class_name === "CamelfsContainerDO");

it("both split Workers must bind the API Worker's ANALYTICS_PIPELINE stream", () => {
  for (const [check, peer] of [[checkCamelfsPair, camelfs], [checkTenantPair, tenant]] as const) {
    assert.match(check(main, { ...peer, pipelines: [] }).join("\n"), /ANALYTICS_PIPELINE stream is undefined/);
    const pipelines = [{ binding: "ANALYTICS_PIPELINE", stream: "other" }];
    assert.match(check(main, { ...peer, pipelines }).join("\n"), /ANALYTICS_PIPELINE stream is other/);
  }
});

it("AgentDO and TenantDO must agree on each per-call stream", () => {
  for (const binding of ["ANALYTICS_CALLS_PIPELINE", "ANALYTICS_ERRORS_PIPELINE"]) {
    const pipelines = tenant.pipelines.filter((p: { binding: string }) => p.binding !== binding);
    assert.ok(checkTenantPair(main, { ...tenant, pipelines }).some(e => e.includes(`${binding} stream is undefined`)));
    pipelines.push({ binding, stream: "other" });
    assert.ok(checkTenantPair(main, { ...tenant, pipelines }).some(e => e.includes(`${binding} stream is other`)));
  }
});

describe("DO script split configs (camelfs)", () => {
  it("the committed pair is the transfer's end state and consistent", () => {
    assert.deepEqual(checkEndState(main, camelfs, "camelfs"), []);
    assert.deepEqual(checkCamelfsPair(main, camelfs), []);
    assert.ok(isCamelfsScript(camelfs) && !isCamelfsScript(main) && !isCamelfsScript(tenant));
    assert.equal(main.migrations, undefined, "a script on `exports` cannot go back to `migrations`");
    // The container application keeps its name: it belongs to the CamelfsContainerDO namespace and moves with it.
    assert.equal(app(camelfs)?.name, "camelrun-v2-prod");
    assert.match(app(camelfs)?.images?.camelfs?.image ?? "", /@sha256:[0-9a-f]{64}$/, "the transfer deploys a digest-pinned image");
    assert.equal(app(main), undefined);
    // In the end state, camelfs binds TenantDO from camelrun-v2-prod-tenant.
    assert.equal(binding(camelfs, "TenantDO")?.script_name, "camelrun-v2-prod-tenant");
  });

  it("no step deletes a namespace, and the old class code stays a tombstone", () => {
    for (const step of ["f1", "f2", "f3", "f4", "r2", "r3", "r4", "cancel", "image-build"]) {
      const { config } = stepConfig(step, main, camelfs, "camelfs");
      for (const [cls, entry] of Object.entries(config.exports ?? {}) as Array<[string, { state?: string }]>) {
        assert.notEqual(entry.state, "deleted", `${step}: ${cls}`);
      }
    }
    for (const cls of CAMELFS_MOVED) assert.equal(main.exports[cls].state, "transferred");
  });

  it("f1 restores camelfs classes locally on main, on exports", () => {
    const { script, config } = stepConfig("f1", main, camelfs, "camelfs");
    assert.equal(script, "main");
    for (const cls of CAMELFS_MOVED) {
      assert.deepEqual(config.exports[cls], { type: "durable-object", storage: "sqlite" });
      assert.equal(binding(config, cls)?.script_name, undefined);
    }
    assert.equal(app(config)?.name, "camelrun-v2-prod");
    // Undoing both splits restores all 8 classes live on main.
    const single = stepConfig("f1", config, tenant, "tenant").config;
    for (const cls of ["TenantDO", "AgentDO", "VoiceCallDO", "SignupGuardDO", "AgentCoreDO", "ChannelDO", ...CAMELFS_MOVED]) {
      assert.equal(single.exports[cls]?.storage, "sqlite", cls);
    }
  });

  it("f2 receives with the container application and no self-binding; f3 commits; f4 binds", () => {
    const f2 = stepConfig("f2", main, camelfs, "camelfs");
    assert.equal(f2.script, "camelfs");
    for (const cls of CAMELFS_MOVED) {
      assert.deepEqual(f2.config.exports[cls], { type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: "camelrun-v2-prod" });
      assert.equal(binding(f2.config, cls), undefined);
    }
    assert.ok(app(f2.config), "transfer_container_parity_mismatch without it");
    assert.deepEqual(stepConfig("f3", main, camelfs, "camelfs"), { script: "main", config: main });
    assert.deepEqual(stepConfig("f4", main, camelfs, "camelfs"), { script: "camelfs", config: camelfs });
  });

  it("the reverse transfer: r2 receives in main, r3 commits in camelfs, r4 = f1", () => {
    const r2 = stepConfig("r2", main, camelfs, "camelfs");
    assert.equal(r2.script, "main");
    for (const cls of CAMELFS_MOVED) assert.equal(r2.config.exports[cls].state, "expecting-transfer");
    assert.equal(binding(r2.config, "CamelfsLineageDO")?.script_name, "camelrun-v2-prod-camelfs");
    assert.equal(binding(r2.config, "CamelfsContainerDO"), undefined, "Wrangler refuses a container on a class bound to another script");
    assert.ok(app(r2.config));
    const r3 = stepConfig("r3", main, camelfs, "camelfs");
    assert.equal(r3.script, "camelfs");
    for (const cls of CAMELFS_MOVED) {
      assert.deepEqual(r3.config.exports[cls], { type: "durable-object", state: "transferred", transferred_to: "camelrun-v2-prod" });
      assert.equal(binding(r3.config, cls)?.script_name, "camelrun-v2-prod");
    }
    assert.equal(app(r3.config), undefined);
    assert.deepEqual(stepConfig("r4", main, camelfs, "camelfs"), stepConfig("f1", main, camelfs, "camelfs"));
  });

  it("cancel drops the receiving entries and the container application, and keeps TenantDO", () => {
    const { script, config } = stepConfig("cancel", main, camelfs, "camelfs");
    assert.equal(script, "camelfs");
    // Only the transferred classes go; the object index was born in this script and stays.
    assert.deepEqual(config.exports, { CamelfsObjectIndexDO: { type: "durable-object", storage: "sqlite" } });
    assert.equal(app(config), undefined);
    assert.deepEqual(bindings(config).map((b) => b.name), ["TENANT_DO", "CAMELFS_OBJECT_INDEX_DO"]);
  });

  it("image-build swaps the pinned digest for the Dockerfile and nothing else", () => {
    const { config } = stepConfig("image-build", main, camelfs, "camelfs");
    assert.deepEqual(app(config).images, { camelfs: { dockerfile: "../camelfsd/Dockerfile.cf-container" } });
    assert.deepEqual({ ...config, containers: undefined }, { ...camelfs, containers: undefined });
  });

  it("the pair check catches a var drift, a missing var, a wrong bucket and a wrong TenantDO binding", () => {
    const drift = { ...camelfs, vars: { ...camelfs.vars, AUTO_SUSPEND_MODE: "enforce" } };
    assert.match(checkCamelfsPair(main, drift).join("\n"), /AUTO_SUSPEND_MODE is "enforce", camelrun-v2-prod has "log"/);
    const { CAMELFS_VM_SIZES: _gone, ...fewer } = camelfs.vars;
    assert.match(checkCamelfsPair(main, { ...camelfs, vars: fewer }).join("\n"), /CAMELFS_VM_SIZES .* is read by the camelfs code but not set/);
    const extra = { ...camelfs, vars: { ...camelfs.vars, DEFAULT_MODEL: main.vars.DEFAULT_MODEL } };
    assert.match(checkCamelfsPair(main, extra).join("\n"), /DEFAULT_MODEL is not read by the camelfs code/);
    const bucket = { ...camelfs, r2_buckets: [{ binding: "CAMELFS_BUCKET", bucket_name: "other" }] };
    assert.match(checkCamelfsPair(main, bucket).join("\n"), /CAMELFS_BUCKET is other/);
    const wrongTenant = { ...camelfs, durable_objects: { ...camelfs.durable_objects, bindings: bindings(camelfs).map((b) => (b.name === "TENANT_DO" ? { ...b, script_name: "camelrun-v2-prod" } : b)) } };
    assert.match(checkCamelfsPair(main, wrongTenant).join("\n"), /TENANT_DO must bind TenantDO with script_name "camelrun-v2-prod-tenant"/);
  });
});

describe("DO script split configs (tenant)", () => {
  it("the committed pair is the transfer's end state and consistent", () => {
    assert.deepEqual(checkEndState(main, tenant, "tenant"), []);
    assert.deepEqual(checkTenantPair(main, tenant), []);
    assert.ok(isTenantScript(tenant) && !isTenantScript(main) && !isTenantScript(camelfs));
    for (const cls of TENANT_MOVED) {
      assert.deepEqual(main.exports[cls], { type: "durable-object", state: "transferred", transferred_to: "camelrun-v2-prod-tenant" });
      assert.deepEqual(tenant.exports[cls], { type: "durable-object", storage: "sqlite" });
      assert.equal(binding(main, cls)?.script_name, "camelrun-v2-prod-tenant");
      assert.equal(binding(tenant, cls)?.script_name, undefined);
    }
    assert.equal(binding(tenant, "AgentDO")?.script_name, "camelrun-v2-prod");
    assert.equal(binding(tenant, "CamelfsLineageDO")?.script_name, "camelrun-v2-prod-camelfs");
    assert.equal(binding(tenant, "CamelfsContainerDO")?.script_name, "camelrun-v2-prod-camelfs");
    assert.equal(binding(tenant, "CodemodeSandbox")?.script_name, "camelrun-v2-codemode-sandbox");
  });

  it("no step deletes a namespace and no containers entry is added", () => {
    for (const step of ["f1", "f2", "f3", "f4", "r2", "r3", "r4", "cancel"]) {
      const { config } = stepConfig(step, main, tenant, "tenant");
      assert.equal(config.containers, undefined, `${step} must not add containers`);
      for (const [cls, entry] of Object.entries(config.exports ?? {}) as Array<[string, { state?: string }]>) {
        assert.notEqual(entry.state, "deleted", `${step}: ${cls}`);
      }
    }
    assert.throws(() => stepConfig("image-build", main, tenant, "tenant"), /only valid for splits with a container/);
  });

  it("f1 keeps camelfs transferred while restoring TenantDO and SignupGuardDO live on main", () => {
    const { script, config } = stepConfig("f1", main, tenant, "tenant");
    assert.equal(script, "main");
    for (const cls of TENANT_MOVED) {
      assert.deepEqual(config.exports[cls], { type: "durable-object", storage: "sqlite" });
      assert.equal(binding(config, cls)?.script_name, undefined);
    }
    for (const cls of CAMELFS_MOVED) {
      assert.equal(config.exports[cls].state, "transferred");
      assert.equal(binding(config, cls)?.script_name, "camelrun-v2-prod-camelfs");
    }
  });

  it("f2 receives without local bindings for moved classes; f3 commits; f4 binds", () => {
    const f2 = stepConfig("f2", main, tenant, "tenant");
    assert.equal(f2.script, "tenant");
    for (const cls of TENANT_MOVED) {
      assert.deepEqual(f2.config.exports[cls], { type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: "camelrun-v2-prod" });
      assert.equal(binding(f2.config, cls), undefined);
    }
    // Remote dependencies are bound from f2 onward so waking objects can reach them immediately.
    assert.equal(binding(f2.config, "AgentDO")?.script_name, "camelrun-v2-prod");
    assert.equal(binding(f2.config, "CamelfsLineageDO")?.script_name, "camelrun-v2-prod-camelfs");
    assert.equal(binding(f2.config, "CodemodeSandbox")?.script_name, "camelrun-v2-codemode-sandbox");
    assert.deepEqual(stepConfig("f3", main, tenant, "tenant"), { script: "main", config: main });
    assert.deepEqual(stepConfig("f4", main, tenant, "tenant"), { script: "tenant", config: tenant });
  });

  it("the reverse transfer keeps bindings pointing at tenant in r2 (no unbound gap), commits in r3, r4 = f1", () => {
    const r2 = stepConfig("r2", main, tenant, "tenant");
    assert.equal(r2.script, "main");
    for (const cls of TENANT_MOVED) {
      assert.deepEqual(r2.config.exports[cls], { type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: "camelrun-v2-prod-tenant" });
      assert.equal(binding(r2.config, cls)?.script_name, "camelrun-v2-prod-tenant");
    }
    const r3 = stepConfig("r3", main, tenant, "tenant");
    assert.equal(r3.script, "tenant");
    for (const cls of TENANT_MOVED) {
      assert.deepEqual(r3.config.exports[cls], { type: "durable-object", state: "transferred", transferred_to: "camelrun-v2-prod" });
      assert.equal(binding(r3.config, cls)?.script_name, "camelrun-v2-prod");
    }
    assert.deepEqual(stepConfig("r4", main, tenant, "tenant"), stepConfig("f1", main, tenant, "tenant"));
  });

  it("cancel drops the receiving entries and keeps remote DO bindings; rebindPeerConfig updates camelfs", () => {
    const { script, config } = stepConfig("cancel", main, tenant, "tenant");
    assert.equal(script, "tenant");
    assert.deepEqual(config.exports, {});
    assert.equal(binding(config, "TenantDO"), undefined);
    assert.equal(binding(config, "SignupGuardDO"), undefined);
    assert.equal(binding(config, "AgentDO")?.script_name, "camelrun-v2-prod");

    const revertedCamelfs = rebindPeerConfig(camelfs, main.name, "tenant");
    assert.equal(binding(revertedCamelfs, "TenantDO")?.script_name, "camelrun-v2-prod");
    assert.equal(binding(revertedCamelfs, "CamelfsLineageDO")?.script_name, undefined);
    const reappliedCamelfs = rebindPeerConfig(revertedCamelfs, tenant.name, "tenant");
    assert.equal(binding(reappliedCamelfs, "TenantDO")?.script_name, "camelrun-v2-prod-tenant");
  });

  it("checkTenantPair catches var drift, missing var, wrong bucket, wrong queue, wrong workflow and wrong DO owner", () => {
    const drift = { ...tenant, vars: { ...tenant.vars, DEFAULT_MODEL: "other/model" } };
    assert.match(checkTenantPair(main, drift).join("\n"), /DEFAULT_MODEL is "other\/model"/);
    const { STRIPE_MODE: _gone, ...fewer } = tenant.vars;
    assert.match(checkTenantPair(main, { ...tenant, vars: fewer }).join("\n"), /STRIPE_MODE .* is read by the tenant code but not set/);
    const extra = { ...tenant, vars: { ...tenant.vars, SIGNUP_MODE: main.vars.SIGNUP_MODE } };
    assert.match(checkTenantPair(main, extra).join("\n"), /SIGNUP_MODE is not read by the tenant code/);
    const badQueue = { ...tenant, queues: { producers: [{ binding: "EVENTS_QUEUE", queue: "other" }] } };
    assert.match(checkTenantPair(main, badQueue).join("\n"), /EVENTS_QUEUE is other/);
    const badWf = { ...tenant, workflows: (tenant.workflows as Array<Record<string, string>>).filter((w) => w.binding !== "ABUSE_STOP_WORKFLOW") };
    assert.match(checkTenantPair(main, badWf).join("\n"), /workflow ABUSE_STOP_WORKFLOW must bind/);
    const badDo = { ...tenant, durable_objects: { ...tenant.durable_objects, bindings: bindings(tenant).filter((b) => b.name !== "CODEMODE_SANDBOX") } };
    assert.match(checkTenantPair(main, badDo).join("\n"), /CODEMODE_SANDBOX must bind CodemodeSandbox/);
  });

  it("requires the tenant to match the API Worker's product email binding and allowed senders", () => {
    const otherBinding = { ...tenant, send_email: [{ name: "CHANNEL_EMAIL" }] };
    assert.match(checkTenantPair(main, otherBinding).join("\n"), /EMAIL binding and allowed_sender_addresses must match/);
    const otherSender = { ...tenant, send_email: [{ name: "EMAIL", allowed_sender_addresses: ["other@example.com"] }] };
    assert.match(checkTenantPair(main, otherSender).join("\n"), /EMAIL binding and allowed_sender_addresses must match/);
    assert.deepEqual(checkTenantPair({ ...main, send_email: [] }, otherBinding), []);
  });

  it("requires TEAMS_ENABLED on the tenant when the API Worker enables Teams", () => {
    const enabled = { ...main, vars: { ...main.vars, TEAMS_ENABLED: "true" } };
    const { TEAMS_ENABLED: _flag, ...vars } = tenant.vars;
    assert.match(checkTenantPair(enabled, { ...tenant, vars }).join("\n"), /TEAMS_ENABLED .* is read by the tenant code but not set/);
    assert.deepEqual(checkTenantPair(enabled, { ...tenant, vars: { ...tenant.vars, TEAMS_ENABLED: "true" } }), []);
  });

  it("the API Worker's own checks still pass on the end-state production config", () => {
    assert.deepEqual(checkWorkerConfig("prod", main).errors, []);
  });
});
