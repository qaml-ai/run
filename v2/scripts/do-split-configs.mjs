#!/usr/bin/env node
/**
 * The Wrangler configs for each deploy of the Durable Object transfer between the API Worker ("main") and the camelfs
 * Worker (docs/operations/do-script-split-runbook.md). The committed configs are the end state: main tombstones
 * CamelfsLineageDO and CamelfsContainerDO (`transferred`) and binds them with `script_name`; the camelfs script owns
 * them, binds them locally and declares the container application. Every intermediate step is derived from those two
 * files here, so the rehearsal and production run the same transformation.
 *
 *   node scripts/do-split-configs.mjs --main worker/wrangler.production.jsonc \
 *     --camelfs worker/wrangler.production-camelfs.jsonc --step f1 [--print]
 *
 * Steps (Cloudflare's four-deploy `exports` transfer, forward and reverse):
 *   f1 main     `migrations` -> `exports`: the two classes live in main, local bindings, the container application.
 *   f2 camelfs  `expecting-transfer` from main and the container application; no binding to the two classes yet.
 *   f2-via-main, f2-via-main-lineage   variants of f2 that bind the classes through main (rehearsal only, see the step).
 *   f3 main     `transferred` tombstones to camelfs, bindings to camelfs, no containers entry (= the committed main).
 *   f4 camelfs  live classes, local bindings, the container application (= the committed camelfs).
 *   r2 main     rollback: `expecting-transfer` from camelfs and the container application; Lineage still bound to
 *               camelfs; CAMELFS_CONTAINER_DO unbound until r4 (see the step).
 *   r3 camelfs  rollback: `transferred` tombstones to main, bindings to main, no containers entry.
 *   r4 main     rollback: = f1 (live in main again).
 *   cancel      camelfs without the receiving entries: cancels a pending transfer (before f3 only).
 *   image-build camelfs as committed, but the image built from camelfsd/Dockerfile.cf-container (deploy.yml).
 *
 * The output is written next to its source config (relative paths in it stay valid) as `.do-split-<step>.jsonc`
 * (gitignored), and its path printed; `--print` prints the JSON instead. Never use a `deleted` state: no step deletes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The classes that move, and the binding name each has in both scripts. */
export const MOVED = { CamelfsLineageDO: "CAMELFS_LINEAGE_DO", CamelfsContainerDO: "CAMELFS_CONTAINER_DO" };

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

function bindingsWith(config, transform) {
  const bindings = (config.durable_objects?.bindings ?? []).map((b) => {
    const cls = Object.keys(MOVED).find((c) => c === b.class_name);
    return cls ? transform({ ...b }) : b;
  });
  return { ...config.durable_objects, bindings };
}

function pointAt(script) {
  return (b) => {
    if (script) b.script_name = script;
    else delete b.script_name;
    return b;
  };
}

function withExports(config, entry) {
  const exports = { ...config.exports };
  for (const cls of Object.keys(MOVED)) exports[cls] = entry(cls);
  return exports;
}

/** Checks the committed end-state pair has the shape the steps assume. Returns a list of problems. */
export function checkEndState(main, camelfs) {
  const problems = [];
  if (main.migrations) problems.push(`${main.name}: still has "migrations"; the end state uses "exports"`);
  if (camelfs.migrations) problems.push(`${camelfs.name}: has "migrations"; it must use "exports"`);
  for (const [cls, bindingName] of Object.entries(MOVED)) {
    const m = main.exports?.[cls];
    if (m?.state !== "transferred" || m.transferred_to !== camelfs.name) problems.push(`${main.name}: exports.${cls} must be { state: "transferred", transferred_to: "${camelfs.name}" }`);
    const c = camelfs.exports?.[cls];
    if (!c || (c.state ?? "created") !== "created" || c.storage !== "sqlite") problems.push(`${camelfs.name}: exports.${cls} must be a live sqlite entry`);
    const mb = main.durable_objects?.bindings?.find((b) => b.class_name === cls);
    if (!mb || mb.name !== bindingName || mb.script_name !== camelfs.name) problems.push(`${main.name}: binding ${bindingName} must point at ${camelfs.name}`);
    const cb = camelfs.durable_objects?.bindings?.find((b) => b.class_name === cls);
    if (!cb || cb.name !== bindingName || cb.script_name) problems.push(`${camelfs.name}: binding ${bindingName} must be local (no script_name)`);
  }
  if ((main.containers ?? []).some((c) => c.class_name in MOVED)) problems.push(`${main.name}: the container application belongs to ${camelfs.name} in the end state`);
  if (!(camelfs.containers ?? []).some((c) => c.class_name === "CamelfsContainerDO")) problems.push(`${camelfs.name}: needs the CamelfsContainerDO container application`);
  for (const [k, v] of Object.entries({ ...main.exports, ...camelfs.exports })) {
    if (v?.state === "deleted") problems.push(`exports.${k} is "deleted": never delete a Durable Object namespace here`);
  }
  return problems;
}

/** The config for one step. `main` and `camelfs` are the parsed end-state configs. */
export function stepConfig(step, main, camelfs) {
  const live = () => ({ type: "durable-object", storage: "sqlite" });
  const containersOf = (config) => (config.containers ?? []).filter((c) => !(c.class_name in MOVED));
  const app = (camelfs.containers ?? []).filter((c) => c.class_name in MOVED);
  switch (step) {
    case "f1":
    case "r4":
      return {
        script: "main",
        config: {
          ...main,
          exports: withExports(main, live),
          durable_objects: bindingsWith(main, pointAt(undefined)),
          containers: [...containersOf(main), ...app],
        },
      };
    case "f2":
      // The receiving entry must declare the container application (Cloudflare refuses a transfer that drops it:
      // transfer_container_parity_mismatch). The two self-bindings come in f4: Cloudflare refuses a binding to a class
      // that is not provisioned yet (code 100406). Until f4, a Lineage or Container object first activated on this
      // version cannot reach the other class: new VM boots fail for those seconds (the runbook's "f3-f4 window").
      return {
        script: "camelfs",
        config: {
          ...camelfs,
          exports: withExports(camelfs, () => ({ type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: main.name })),
          durable_objects: { ...camelfs.durable_objects, bindings: camelfs.durable_objects.bindings.filter((b) => !(b.class_name in MOVED)) },
        },
      };
    case "f2-via-main":
    case "f2-via-main-lineage":
      // Variants of f2 (docs/perf/do-split-binding-rehearsal-2026-12-06.md): the receiving version binds the two
      // classes through main (script_name), which owns them until f3, instead of leaving them out, so an object that
      // first wakes between f3 and f4 can still reach the other class if the bindings follow the namespace to its new
      // owner. Wrangler refuses `f2-via-main` as it stands: it will not attach a container to a class whose binding
      // names another script (it finds the binding by class name, so another binding name does not help).
      // `f2-via-main-lineage` binds only CAMELFS_LINEAGE_DO through main and is what Wrangler deploys; the rehearsal
      // then adds CAMELFS_CONTAINER_DO through main with the script settings API (rehearse.sh container-via-main).
      return {
        script: "camelfs",
        config: {
          ...camelfs,
          exports: withExports(camelfs, () => ({ type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: main.name })),
          durable_objects: {
            ...camelfs.durable_objects,
            bindings: bindingsWith(camelfs, pointAt(main.name)).bindings
              .filter((b) => step === "f2-via-main" || b.class_name !== "CamelfsContainerDO"),
          },
        },
      };
    case "f3":
      return { script: "main", config: main };
    case "f4":
      return { script: "camelfs", config: camelfs };
    case "r2":
      // As f2, the receiver declares the container application. Wrangler refuses a container on a class whose binding
      // names another script, and an extra local binding is refused until the class is provisioned (code 100406), so
      // CAMELFS_CONTAINER_DO is unbound in main until r4: for those minutes the API treats Containers as absent
      // (instance types, environment builds) and, after r3, new VM boots fail. CAMELFS_LINEAGE_DO keeps pointing at
      // camelfs, so workspaces keep working.
      return {
        script: "main",
        config: {
          ...main,
          exports: withExports(main, () => ({ type: "durable-object", state: "expecting-transfer", storage: "sqlite", transfer_from: camelfs.name })),
          durable_objects: { ...main.durable_objects, bindings: bindingsWith(main, pointAt(camelfs.name)).bindings.filter((b) => b.class_name !== "CamelfsContainerDO") },
          containers: [...containersOf(main), ...app],
        },
      };
    case "r3":
      return {
        script: "camelfs",
        config: {
          ...camelfs,
          exports: withExports(camelfs, () => ({ type: "durable-object", state: "transferred", transferred_to: main.name })),
          durable_objects: bindingsWith(camelfs, pointAt(main.name)),
          containers: containersOf(camelfs),
        },
      };
    case "cancel":
      // Before f3 only: the camelfs script without the receiving entries, which cancels the pending transfer. Nothing
      // has moved; main keeps both namespaces.
      return {
        script: "camelfs",
        config: {
          ...camelfs,
          exports: Object.fromEntries(Object.entries(camelfs.exports ?? {}).filter(([cls]) => !(cls in MOVED))),
          durable_objects: { ...camelfs.durable_objects, bindings: camelfs.durable_objects.bindings.filter((b) => !(b.class_name in MOVED)) },
          containers: containersOf(camelfs),
        },
      };
    case "image-build":
      // Not a transfer step: the camelfs config with the image built from the Dockerfile instead of the pinned digest,
      // for a deploy that rolls out a new camelfsd image (.github/workflows/deploy.yml).
      return {
        script: "camelfs",
        config: {
          ...camelfs,
          containers: (camelfs.containers ?? []).map((c) =>
            c.class_name in MOVED ? { ...c, images: { camelfs: { dockerfile: "../camelfsd/Dockerfile.cf-container" } } } : c),
        },
      };
    default:
      throw new Error(`unknown step ${step} (f1 f2 f2-via-main f2-via-main-lineage f3 f4 r2 r3 r4 cancel image-build)`);
  }
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const mainPath = arg("main");
  const camelfsPath = arg("camelfs");
  const step = arg("step");
  if (!mainPath || !camelfsPath || !step) {
    console.error("usage: node scripts/do-split-configs.mjs --main <main.jsonc> --camelfs <camelfs.jsonc> --step f1|f2|f2-via-main|f2-via-main-lineage|f3|f4|r2|r3|r4|cancel|image-build [--print]");
    return 2;
  }
  const mainConfig = parseJsonc(readFileSync(mainPath, "utf8"));
  const camelfsConfig = parseJsonc(readFileSync(camelfsPath, "utf8"));
  const problems = checkEndState(mainConfig, camelfsConfig);
  if (problems.length) {
    for (const p of problems) console.error(`do-split-configs: ${p}`);
    return 1;
  }
  const { script, config } = stepConfig(step, mainConfig, camelfsConfig);
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (argv.includes("--print")) {
    process.stdout.write(text);
    return 0;
  }
  const source = script === "main" ? mainPath : camelfsPath;
  const out = join(dirname(source), `.do-split-${step}.${basename(source).replace(/\.jsonc?$/, "")}.jsonc`);
  writeFileSync(out, text);
  console.log(out);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
