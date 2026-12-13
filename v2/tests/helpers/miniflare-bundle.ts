import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export function bundleWorkers(workerOut: string, sandboxOut?: string) {
  const env = { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") };
  const bundle = (config: string, dir: string) => {
    execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", config, "--outdir", dir], {
      cwd: ROOT, env, stdio: "pipe",
    });
  };
  bundle("worker/wrangler.jsonc", workerOut);
  if (sandboxOut) bundle("codemode-sandbox/wrangler.jsonc", sandboxOut);
}

export function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      modules[entry] = { type: "wasm", contents: new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}
