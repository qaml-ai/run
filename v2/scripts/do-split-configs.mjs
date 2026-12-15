#!/usr/bin/env node
/**
 * The Wrangler configs for each deploy of a Durable Object transfer between the API Worker ("main") and a split
 * Worker (`camelfs` or `tenant`; docs/operations/do-script-split-runbook.md, docs/operations/tenant-do-split-runbook.md).
 * The committed configs are the end state: main tombstones the moved classes (`transferred`) and binds them with
 * `script_name`; the split script owns them and binds them locally (and declares any moved container application).
 * Every intermediate step is derived from those two files here, so rehearsals and production run the same transformation.
 *
 *   node scripts/do-split-configs.mjs --main worker/wrangler.production.jsonc \
 *     --camelfs worker/wrangler.production-camelfs.jsonc --step f1 [--print]
 *   node scripts/do-split-configs.mjs --main worker/wrangler.production.jsonc \
 *     --tenant worker/wrangler.production-tenant.jsonc --step f2 [--print]
 *   node scripts/do-split-configs.mjs --main worker/wrangler.production.jsonc \
 *     --tenant worker/wrangler.production-tenant.jsonc --peer worker/wrangler.production-camelfs.jsonc \
 *     --step rebind-main [--print]
 *
 * Steps (Cloudflare's four-deploy `exports` transfer, forward and reverse):
 *   f1 main       the moved classes live in main, local bindings (+ moved container application, if any).
 *                 Note: for `tenant`, production main already uses `exports` (f1 is only needed to ship new main code
 *                 before the transfer, or in a single-script comparison).
 *   f2 target     `expecting-transfer` from main (+ moved container app, if any); no binding to the moved classes yet.
 *   f3 main       `transferred` tombstones to target, bindings to target (= the committed main).
 *   f4 target     live classes, local bindings (= the committed target).
 *   r2 main       rollback: `expecting-transfer` from target; bindings keep pointing at target (except a moved
 *                 container class, which Wrangler refuses to bind to another script while declaring its container).
 *   r3 target     rollback: `transferred` tombstones to main, bindings to main, no moved containers entry.
 *   r4 main       rollback: = f1 (live in main again).
 *   cancel        target without the receiving entries: cancels a pending transfer (before f3 only).
 *   rebind-main   peer script (`--peer`) with moved classes' bindings pointed back at main (tenant rollback).
 *   rebind-target peer script (`--peer`) with moved classes' bindings pointed at target (= committed peer).
 *   image-build   camelfs as committed, but the image built from camelfsd/Dockerfile.cf-container (deploy.yml).
 *
 * The output is written next to its source config (relative paths in it stay valid) as `.do-split-<step>.*.jsonc`
 * (gitignored), and its path printed; `--print` prints the JSON instead. Never use a `deleted` state: no step deletes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Supported Durable Object splits. */
export const SPLITS = {
  camelfs: {
    script: "camelfs",
    moved: { CamelfsLineageDO: "CAMELFS_LINEAGE_DO", CamelfsContainerDO: "CAMELFS_CONTAINER_DO" },
    containerClass: "CamelfsContainerDO",
  },
  tenant: {
    script: "tenant",
    moved: { TenantDO: "TENANT_DO", SignupGuardDO: "SIGNUP_GUARD_DO" },
    containerClass: null,
  },
};

/** Backwards-compatible alias for the camelfs split's moved classes. */
export const MOVED = SPLITS.camelfs.moved;

function resolveSplit(split = "camelfs") {
  if (typeof split === "string") {
    const spec = SPLITS[split];
    if (!spec) throw new Error(`unknown split ${split} (${Object.keys(SPLITS).join(", ")})`);
    return spec;
  }
  return split;
}

/** JSONC to JSON (the same rules as scripts/check-worker-config.ts's parseJsonc). */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function bindingsWith(config, moved, transform) {
  const bindings = (config.durable_objects?.bindings ?? []).map((b) => (b.class_name in moved ? transform({ ...b }) : b));
  return { ...config.durable_objects, bindings };
}

function pointAt(script) {
  return (b) => {
    if (script) b.script_name = script;
    else delete b.script_name;
    return b;
  };
}

function withExports(config, moved, entry) {
  const exports = { ...config.exports };
  for (const cls of Object.keys(moved)) exports[cls] = entry(cls);
  return exports;
}

/** Checks the committed end-state pair has the shape the steps assume. Returns a list of problems. */
export function checkEndState(main, target, split = "camelfs") {
  const spec = resolveSplit(split);
  const { moved, containerClass } = spec;
  const problems = [];
  if (main.migrations) problems.push(`${main.name}: still has "migrations"; the end state uses "exports"`);
  if (target.migrations) problems.push(`${target.name}: has "migrations"; it must use "exports"`);
  for (const [cls, bindingName] of Object.entries(moved)) {
    const m = main.exports?.[cls];
    if (m?.state !== "transferred" || m.transferred_to !== target.name) problems.push(`${main.name}: exports.${cls} must be { state: "transferred", transferred_to: "${target.name}" }`);
    const t = target.exports?.[cls];
    if (!t || (t.state ?? "created") !== "created" || t.storage !== "sqlite") problems.push(`${target.name}: exports.${cls} must be a live sqlite entry`);
    const mb = main.durable_objects?.bindings?.find((b) => b.class_name === cls);
    if (!mb || mb.name !== bindingName || mb.script_name !== target.name) problems.push(`${main.name}: binding ${bindingName} must point at ${target.name}`);
    const tb = target.durable_objects?.bindings?.find((b) => b.class_name === cls);
    if (!tb || tb.name !== bindingName || tb.script_name) problems.push(`${target.name}: binding ${bindingName} must be local (no script_name)`);
  }
  if (containerClass) {
    if ((main.containers ?? []).some((c) => c.class_name in moved)) problems.push(`${main.name}: the container application belongs to ${target.name} in the end state`);
    if (!(target.containers ?? []).some((c) => c.class_name === containerClass)) problems.push(`${target.name}: needs the ${containerClass} container application`);
  }
  for (const [k, v] of Object.entries({ ...main.exports, ...target.exports })) {
    if (v?.state === "deleted") problems.push(`exports.${k} is "deleted": never delete a Durable Object namespace here`);
  }
  return problems;
}

/** Rewrites a peer Worker config's bindings for the split's moved classes to point at `ownerScript`. */
export function rebindPeerConfig(peer, ownerScript, split = "tenant") {
  const { moved } = resolveSplit(split);
  const targetScript = ownerScript === peer.name ? undefined : ownerScript;
  return {
    ...peer,
    durable_objects: bindingsWith(peer, moved, pointAt(targetScript)),
  };
}

/** The config for one step. `main` and `target` are the parsed end-state configs. */
export function stepConfig(step, main, target, split = "camelfs") {
  const spec = resolveSplit(split);
  const { moved, containerClass, script: targetScript } = spec;
  // The production API entry omits classes owned by the split Workers. When main hosts
  // or receives a class, build the full index.ts entry, including the container gateways.
  const fullBuild = { ...main.build, command: "node scripts/split-build.mjs --require-commit" };
  const live = () => ({ type: "durable-object", storage: "sqlite" });
  const containersOf = (config) => (config.containers ?? []).filter((c) => !(c.class_name in moved));
  const app = containerClass ? (target.containers ?? []).filter((c) => c.class_name in moved) : [];
  const withContainers = (config, list) => {
    const out = { ...config };
    if (list.length > 0) out.containers = list;
    else delete out.containers;
    return out;
  };

  switch (step) {
    case "f1":
    case "r4": {
      const base = {
        ...main,
        build: fullBuild,
        exports: withExports(main, moved, live),
        durable_objects: bindingsWith(main, moved, pointAt(undefined)),
      };
      return {
        script: "main",
        config: containerClass ? withContainers(base, [...containersOf(main), ...app]) : base,
      };
    }
    case "f2":
      // The receiving script cannot bind its moved classes until step 3 commits the transfer (Cloudflare refuses a
      // binding to a class that is not provisioned yet, code 100406). If a container class moves, the receiving entry
      // must declare its container application (transfer_container_parity_mismatch otherwise).
      return {
        script: targetScript,
        config: {
          ...target,
          exports: withExports(target, moved, () => ({ type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: main.name })),
          durable_objects: { ...target.durable_objects, bindings: (target.durable_objects?.bindings ?? []).filter((b) => !(b.class_name in moved)) },
        },
      };
    case "f3":
      return { script: "main", config: main };
    case "f4":
      return { script: targetScript, config: target };
    case "r2": {
      // Main announces it will receive the moved classes back. Bindings keep pointing at target, except a moved
      // container class: Wrangler refuses a container on a class whose binding names another script, and Cloudflare
      // refuses a local binding until the class is provisioned (code 100406).
      const bindings = bindingsWith(main, moved, pointAt(target.name)).bindings.filter((b) => !containerClass || b.class_name !== containerClass);
      const base = {
        ...main,
        build: fullBuild,
        exports: withExports(main, moved, () => ({ type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: target.name })),
        durable_objects: { ...main.durable_objects, bindings },
      };
      return {
        script: "main",
        config: containerClass ? withContainers(base, [...containersOf(main), ...app]) : base,
      };
    }
    case "r3": {
      const base = {
        ...target,
        exports: withExports(target, moved, () => ({ type: "durable-object", state: "transferred", transferred_to: main.name })),
        durable_objects: bindingsWith(target, moved, pointAt(main.name)),
      };
      return {
        script: targetScript,
        config: containerClass ? withContainers(base, containersOf(target)) : base,
      };
    }
    case "cancel": {
      // Before f3 only: the receiving script without the receiving entries, which cancels the pending transfer.
      const base = {
        ...target,
        exports: Object.fromEntries(Object.entries(target.exports ?? {}).filter(([cls]) => !(cls in moved))),
        durable_objects: { ...target.durable_objects, bindings: (target.durable_objects?.bindings ?? []).filter((b) => !(b.class_name in moved)) },
      };
      return {
        script: targetScript,
        config: containerClass ? withContainers(base, containersOf(target)) : base,
      };
    }
    case "image-build":
      if (!containerClass) throw new Error(`step image-build is only valid for splits with a container application (not ${targetScript})`);
      // Not a transfer step: the camelfs config with the image built from the Dockerfile instead of the pinned digest,
      // for a deploy that rolls out a new camelfsd image (.github/workflows/deploy.yml).
      return {
        script: targetScript,
        config: {
          ...target,
          containers: (target.containers ?? []).map((c) =>
            c.class_name in moved ? { ...c, images: { camelfs: { dockerfile: "../camelfsd/Dockerfile.cf-container" } } } : c),
        },
      };
    default:
      throw new Error(`unknown step ${step} (f1 f2 f3 f4 r2 r3 r4 cancel rebind-main rebind-target image-build)`);
  }
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const mainPath = arg("main");
  const camelfsPath = arg("camelfs");
  const tenantPath = arg("tenant");
  const targetPath = arg("target") ?? tenantPath ?? camelfsPath;
  const peerPath = arg("peer");
  const splitName = arg("split") ?? (tenantPath ? "tenant" : "camelfs");
  const step = arg("step");
  if (!mainPath || !targetPath || !step) {
    console.error(
      "usage: node scripts/do-split-configs.mjs --main <main.jsonc> (--camelfs <camelfs.jsonc> | --tenant <tenant.jsonc>) [--peer <peer.jsonc>] --step f1|f2|f3|f4|r2|r3|r4|cancel|rebind-main|rebind-target|image-build [--print]",
    );
    return 2;
  }
  const mainConfig = parseJsonc(readFileSync(mainPath, "utf8"));
  const targetConfig = parseJsonc(readFileSync(targetPath, "utf8"));
  const problems = checkEndState(mainConfig, targetConfig, splitName);
  if (problems.length) {
    for (const p of problems) console.error(`do-split-configs: ${p}`);
    return 1;
  }
  let source;
  let config;
  if (step === "rebind-main" || step === "rebind-target") {
    if (!peerPath) {
      console.error(`do-split-configs: --peer <peer.jsonc> is required for --step ${step}`);
      return 2;
    }
    const peerConfig = parseJsonc(readFileSync(peerPath, "utf8"));
    source = peerPath;
    config = rebindPeerConfig(peerConfig, step === "rebind-main" ? mainConfig.name : targetConfig.name, splitName);
  } else {
    const res = stepConfig(step, mainConfig, targetConfig, splitName);
    source = res.script === "main" ? mainPath : targetPath;
    config = res.config;
  }
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (argv.includes("--print")) {
    process.stdout.write(text);
    return 0;
  }
  const tag = splitName === "camelfs" ? step : `${splitName}-${step}`;
  const out = join(dirname(source), `.do-split-${tag}.${basename(source).replace(/\.jsonc?$/, "")}.jsonc`);
  writeFileSync(out, text);
  console.log(out);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
