import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { parseJsonc } from "../scripts/do-split-configs.mjs";

const root = join(import.meta.dirname, "../..");
const targets = ["worker", "containers", "ingress", "svg_renderer", "codemode_sandbox", "ops_mcp"];
const workers = targets.filter(name => name !== "containers");

function select(paths: string[], env: Record<string, string> = {}) {
  const flags = execFileSync("bash", ["-euc", `
    source scripts/ci/select-workers.sh
    echo ${targets.map(name => `"$${name}"`).join(" ")}
  `], {
    cwd: root, env: { deploy_all: "false", ...env }, encoding: "utf8",
    input: paths.map(path => path + "\0").join(""),
  }).trim().split(" ");
  assert.equal(flags.length, targets.length);
  return targets.filter((_, i) => flags[i] === "true");
}

test("V2-L61: #2003 changes the API's guest script as well as the sandbox", () => {
  assert.deepEqual(select(["v2/codemode-sandbox/src/tool-aliases.ts"]), ["worker", "codemode_sandbox"]);
  assert.deepEqual(select(["docs/guides/tools.md", "v2/docs/LIMITATIONS.md", "v2/tests/codemode-compat.test.ts"]), []);
  assert.deepEqual(select(["docs/pricing.md"]), []);
});

test("shared inputs select their consumers and leave unrelated Workers alone", () => {
  assert.deepEqual(select(["v2/shared/scan-login.ts"]), ["worker", "ingress", "ops_mcp"]);
  assert.deepEqual(select(["shared/ops-types.ts"]), ["worker", "ops_mcp"]);
  for (const path of ["v2/worker/src/lib/image-header.ts", "v2/worker/src/lib/crc32.ts", "v2/svg-renderer/limits.ts"]) {
    assert.deepEqual(select([path]), ["worker", "svg_renderer"], path);
  }
  for (const path of ["v2/config/settings.json", "v2/scripts/split-build.mjs", "v2/worker/src/index.ts"]) {
    assert.deepEqual(select([path]), ["worker"], path);
  }
  assert.deepEqual(select(["v2/svg-renderer/fonts/NotoSans-Regular.ttf"]), ["svg_renderer"]);
  for (const path of ["docs/SKILL.md", "docs/llms.txt", "docs/llms-full.txt", "docs/assets/social-preview.png", "package-lock.json"]) {
    assert.deepEqual(select([path]), ["ingress"], path);
  }
  for (const path of ["v2/package.json", "v2/package-lock.json", "v2/tsconfig.json"]) {
    assert.deepEqual(select([path]), workers, path);
  }
});

test("force inputs, missing baseline and container rollout rules", () => {
  for (const name of workers) assert.deepEqual(select([], { [`FORCE_${name.toUpperCase()}`]: "true" }), [name]);
  assert.deepEqual(select([], { FORCE_CONTAINERS: "true" }), ["worker", "containers"]);
  assert.deepEqual(select([], { deploy_all: "true" }), workers);
  assert.deepEqual(select(["v2/camelfsd/go.mod"], { deploy_all: "true" }), targets);
  assert.deepEqual(select(["v2/worker/wrangler.production-camelfs.jsonc"]), ["worker"]);
  assert.deepEqual(select(["main_test.go", "testdata/x", "README.md", "scripts/build.sh"].map(p => "v2/camelfsd/" + p)), []);
  assert.deepEqual(select(["v2/camelfsd/Dockerfile.cf-container", "console/web/index.html"]), ["worker", "containers", "ingress"]);
});

test("every cross-directory bundle input selects the Worker that imports it", async () => {
  // Follow local imports (including dynamic imports and assets) without bundling npm dependencies.
  // The three split builds take their source entry from build.command and point main at generated JS.
  for (const name of workers) {
    const dir = "v2/" + name.replaceAll("_", "-");
    const configs = name === "worker"
      ? ["wrangler.production.jsonc", "wrangler.production-tenant.jsonc", "wrangler.production-camelfs.jsonc"]
      : ["wrangler.jsonc"];
    const entryPoints = configs.map(file => {
      const path = join(dir, file);
      assert.ok(select([path]).includes(name), path);
      const config = parseJsonc(readFileSync(join(root, path), "utf8"));
      if (name !== "worker") return join(dir, config.main);
      const entry = /--entry (\S+)/.exec(config.build.command);
      assert.ok(entry, path);
      return join("v2", entry[1]);
    });
    const { metafile } = await build({
      absWorkingDir: root, entryPoints, bundle: true, packages: "external", format: "esm",
      loader: { ".ttf": "binary", ".wasm": "binary", ".txt": "text" },
      outdir: "out", write: false, metafile: true,
    });
    for (const path of Object.keys(metafile.inputs)) {
      if (path.startsWith(dir + "/")) continue;
      assert.ok(select([path]).includes(name), `${path} must deploy ${name} in scripts/ci/select-workers.sh`);
    }
  }
});
