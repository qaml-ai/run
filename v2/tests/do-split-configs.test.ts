/**
 * The Durable Object transfer between camelrun-v2-prod and camelrun-v2-prod-camelfs
 * (docs/operations/do-script-split-runbook.md): the committed configs are its end state, each deploy's config is
 * derived by scripts/do-split-configs.mjs, and scripts/check-worker-config.ts keeps the pair consistent.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkCamelfsPair, checkWorkerConfig, isCamelfsScript, parseJsonc } from "../scripts/check-worker-config.ts";
import { checkEndState, stepConfig } from "../scripts/do-split-configs.mjs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const read = (name: string) => parseJsonc(readFileSync(join(import.meta.dirname, "../worker", name), "utf8")) as Record<string, any>;
const main = read("wrangler.production.jsonc");
const camelfs = read("wrangler.production-camelfs.jsonc");
const MOVED = ["CamelfsLineageDO", "CamelfsContainerDO"];
type Binding = { name: string; class_name: string; script_name?: string };
const bindings = (c: Record<string, any>): Binding[] => c.durable_objects?.bindings ?? [];
const binding = (c: Record<string, any>, cls: string) => bindings(c).find((b) => b.class_name === cls);
const app = (c: Record<string, any>) => (c.containers ?? []).find((x: { class_name?: string }) => x.class_name === "CamelfsContainerDO");

describe("DO script split configs", () => {
  it("the committed pair is the transfer's end state and consistent", () => {
    assert.deepEqual(checkEndState(main, camelfs), []);
    assert.deepEqual(checkCamelfsPair(main, camelfs), []);
    assert.ok(isCamelfsScript(camelfs) && !isCamelfsScript(main));
    assert.equal(main.migrations, undefined, "a script on `exports` cannot go back to `migrations`");
    // The container application keeps its name: it belongs to the CamelfsContainerDO namespace and moves with it.
    assert.equal(app(camelfs)?.name, "camelrun-v2-prod");
    assert.match(app(camelfs)?.images?.camelfs?.image ?? "", /@sha256:[0-9a-f]{64}$/, "the transfer deploys a digest-pinned image");
    assert.equal(app(main), undefined);
  });

  it("no step deletes a namespace, and the old class code stays a tombstone", () => {
    for (const step of ["f1", "f2", "f2-via-main", "f2-via-main-lineage", "f3", "f4", "r2", "r3", "r4", "cancel", "image-build"]) {
      const { config } = stepConfig(step, main, camelfs);
      for (const [cls, entry] of Object.entries(config.exports ?? {}) as Array<[string, { state?: string }]>) {
        assert.notEqual(entry.state, "deleted", `${step}: ${cls}`);
      }
    }
    for (const cls of MOVED) assert.equal(main.exports[cls].state, "transferred");
  });

  it("f1 is today's production as one script, on exports", () => {
    const { script, config } = stepConfig("f1", main, camelfs);
    assert.equal(script, "main");
    for (const cls of MOVED) {
      assert.deepEqual(config.exports[cls], { type: "durable-object", storage: "sqlite" });
      assert.equal(binding(config, cls)?.script_name, undefined);
    }
    assert.equal(app(config)?.name, "camelrun-v2-prod");
    // Every class production has a namespace for is declared live.
    for (const cls of ["TenantDO", "AgentDO", "VoiceCallDO", "SignupGuardDO", "AgentCoreDO", "ChannelDO", ...MOVED]) {
      assert.equal(config.exports[cls]?.storage, "sqlite", cls);
    }
  });

  it("f2 receives with the container application and no self-binding; f3 commits; f4 binds", () => {
    const f2 = stepConfig("f2", main, camelfs);
    assert.equal(f2.script, "camelfs");
    for (const cls of MOVED) {
      assert.deepEqual(f2.config.exports[cls], { type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: "camelrun-v2-prod" });
      assert.equal(binding(f2.config, cls), undefined);
    }
    assert.ok(app(f2.config), "transfer_container_parity_mismatch without it");
    assert.equal(binding(f2.config, "TenantDO")?.script_name, "camelrun-v2-prod");
    assert.deepEqual(stepConfig("f3", main, camelfs), { script: "main", config: main });
    assert.deepEqual(stepConfig("f4", main, camelfs), { script: "camelfs", config: camelfs });
  });

  it("f2-via-main binds both classes through main; f2-via-main-lineage only the Lineage; f2 is unchanged", () => {
    const f2 = stepConfig("f2", main, camelfs).config;
    for (const step of ["f2-via-main", "f2-via-main-lineage"]) {
      const { script, config } = stepConfig(step, main, camelfs);
      assert.equal(script, "camelfs");
      // Everything but the two bindings is f2's: the receiving entries, the container application, TenantDO.
      assert.deepEqual(config.exports, f2.exports);
      assert.deepEqual(config.containers, f2.containers);
      assert.deepEqual(binding(config, "TenantDO"), binding(f2, "TenantDO"));
      assert.deepEqual(binding(config, "CamelfsLineageDO"), { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO", script_name: "camelrun-v2-prod" });
    }
    assert.deepEqual(binding(stepConfig("f2-via-main", main, camelfs).config, "CamelfsContainerDO"),
      { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO", script_name: "camelrun-v2-prod" });
    assert.equal(binding(stepConfig("f2-via-main-lineage", main, camelfs).config, "CamelfsContainerDO"), undefined,
      "Wrangler refuses a container on a class bound to another script");
    // The committed configs are not touched.
    assert.equal(binding(camelfs, "CamelfsLineageDO")?.script_name, undefined);
    assert.deepEqual(bindings(f2).map((b) => b.name), ["TENANT_DO"]);
  });

  it("the reverse transfer: r2 receives in main, r3 commits in camelfs, r4 = f1", () => {
    const r2 = stepConfig("r2", main, camelfs);
    assert.equal(r2.script, "main");
    for (const cls of MOVED) assert.equal(r2.config.exports[cls].state, "expecting-transfer");
    assert.equal(binding(r2.config, "CamelfsLineageDO")?.script_name, "camelrun-v2-prod-camelfs");
    assert.equal(binding(r2.config, "CamelfsContainerDO"), undefined, "Wrangler refuses a container on a class bound to another script");
    assert.ok(app(r2.config));
    const r3 = stepConfig("r3", main, camelfs);
    assert.equal(r3.script, "camelfs");
    for (const cls of MOVED) {
      assert.deepEqual(r3.config.exports[cls], { type: "durable-object", state: "transferred", transferred_to: "camelrun-v2-prod" });
      assert.equal(binding(r3.config, cls)?.script_name, "camelrun-v2-prod");
    }
    assert.equal(app(r3.config), undefined);
    assert.deepEqual(stepConfig("r4", main, camelfs), stepConfig("f1", main, camelfs));
  });

  it("cancel drops the receiving entries and the container application, and keeps TenantDO", () => {
    const { script, config } = stepConfig("cancel", main, camelfs);
    assert.equal(script, "camelfs");
    assert.deepEqual(config.exports, {});
    assert.equal(app(config), undefined);
    assert.deepEqual(bindings(config).map((b) => b.name), ["TENANT_DO"]);
  });

  it("image-build swaps the pinned digest for the Dockerfile and nothing else", () => {
    const { config } = stepConfig("image-build", main, camelfs);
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
    const tenant = { ...camelfs, durable_objects: { ...camelfs.durable_objects, bindings: bindings(camelfs).filter((b) => b.name !== "TENANT_DO") } };
    assert.match(checkCamelfsPair(main, tenant).join("\n"), /TENANT_DO must bind TenantDO/);
  });

  it("the API Worker's own checks still pass on the end-state production config", () => {
    assert.deepEqual(checkWorkerConfig("prod", main).errors, []);
  });
});
