import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { main } from "../src/cli.ts";
import { isDefaultSecretPath, scanLocalRepo } from "../src/repo.ts";

function cliIo(env: Record<string, string>, tty = false) {
  let out = "", err = "";
  return {
    io: { out: (s: string) => { out += `${s}\n`; }, err: (s: string) => { err += `${s}\n`; }, write: (s: string) => { out += s; }, tty, env },
    getOut: () => out,
    getErr: () => err,
  };
}

const tempDirs: string[] = [];
function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-repo-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function withServer(handler: (req: Request) => Promise<Response> | Response, fn: (baseUrl: string) => Promise<void>) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req);
  }) as typeof fetch;
  return fn("https://camelrun.test").finally(() => {
    globalThis.fetch = origFetch;
  });
}

describe("camelrun repo CLI", () => {
  it("matches default secret patterns accurately", () => {
    for (const p of [".env", ".env.local", "sub/server.key", ".aws/credentials", ".ssh/id_ed25519", ".npmrc"]) {
      assert.equal(isDefaultSecretPath(p), true, `expected secret: ${p}`);
    }
    for (const p of [".env.example", ".env.sample", "src/index.ts"]) {
      assert.equal(isDefaultSecretPath(p), false, `expected safe: ${p}`);
    }
  });

  it("git mode: omits deleted tracked files, skips symlinks with warning, excludes secrets, supports --dry-run and --include-secrets", async () => {
    const repoDir = mkTempDir();
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, ".aws"), { recursive: true });
    writeFileSync(join(repoDir, ".gitignore"), "*.log\n");
    writeFileSync(join(repoDir, "src/main.ts"), "export const v = 1;\n");
    writeFileSync(join(repoDir, "deleted.ts"), "gone soon\n");
    writeFileSync(join(repoDir, ".env.example"), "SECRET=example\n");
    writeFileSync(join(repoDir, ".env.prod"), "SECRET=1\n");
    writeFileSync(join(repoDir, ".aws/credentials"), "KEY=2\n");
    execFileSync("git", ["add", "-f", "src/main.ts", "deleted.ts", ".env.example", ".env.prod", ".aws/credentials"], { cwd: repoDir, stdio: "ignore" });
    rmSync(join(repoDir, "deleted.ts"));
    writeFileSync(join(repoDir, "debug.log"), "ignored\n");
    symlinkSync("src/main.ts", join(repoDir, "link-ok.ts"));

    const scanDefault = scanLocalRepo(repoDir);
    assert.equal(scanDefault.usedGit, true);
    assert.deepEqual(scanDefault.entries.map((e) => e.path).sort(), [".env.example", ".gitignore", "src/main.ts"]);
    assert.deepEqual(scanDefault.secretExcluded.sort(), [".aws/credentials", ".env.prod"]);
    assert.ok(scanDefault.warnings.some((w) => w.includes("Skipped symlink: link-ok.ts")));

    const scanWithSecrets = scanLocalRepo(repoDir, { includeSecrets: true, exclude: ["*.example"] });
    assert.ok(scanWithSecrets.entries.some((e) => e.path === ".env.prod"));
    assert.ok(!scanWithSecrets.entries.some((e) => e.path === ".env.example"));

    const h = cliIo({ CAMELRUN_API_KEY: "k", CAMELRUN_URL: "https://camelrun.test" });
    const code = await main(["repo", "push", repoDir, "--dry-run", "--json"], h.io);
    assert.equal(code, 0);
    assert.equal(h.getErr(), "");
    const dryJson = JSON.parse(h.getOut());
    assert.equal(dryJson.dryRun, true);
    assert.ok(dryJson.secretExcluded.includes(".env.prod"));
  });

  it("non-git mode warns to git init, filters cache/secret/--exclude, and diff/apply/pull require --from", async () => {
    const dir = mkTempDir();
    mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "node_modules/pkg/index.js"), "ignored\n");
    writeFileSync(join(dir, "src/app.ts"), "export const v = 1;\n");
    writeFileSync(join(dir, "tmp.txt"), "excluded\n");

    const scan = scanLocalRepo(dir, { exclude: ["*.txt"] });
    assert.equal(scan.usedGit, false);
    assert.deepEqual(scan.entries.map((e) => e.path), ["src/app.ts"]);
    assert.ok(scan.warnings.some((w) => w.includes("git init")));

    const badIo = cliIo({ CAMELRUN_API_KEY: "k", CAMELRUN_URL: "https://camelrun.test" });
    const badPullCode = await main(["repo", "pull", "repo_1", dir], badIo.io);
    assert.equal(badPullCode, 1);
    assert.match(badIo.getErr(), /--from/);

    await withServer(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v2/repos/repo_1/diff") {
        return Response.json({
          from: "a".repeat(64),
          to: "b".repeat(64),
          identical: false,
          files: [{ path: "src/app.ts", status: "modified" }],
          summary: { added: 0, modified: 1, deleted: 0, totalFiles: 1 },
          ...(url.searchParams.get("statOnly") === "1" ? {} : { patch: "@@ -1 +1 @@\n-v=1\n+v=2" }),
          truncated: false,
        });
      }
      if (url.pathname === "/v2/repos/repo_1/files") {
        return Response.json({ commit: "b".repeat(64), path: "src/app.ts", size: 19, mode: 0o644, binary: false, content: "export const v = 2;\n", base64: null });
      }
      return Response.json({ error: { code: "not_found", message: "nope" } }, { status: 404 });
    }, async (baseUrl) => {
      for (const sub of ["apply", "pull"] as const) {
        writeFileSync(join(dir, "src/app.ts"), "export const v = 1;\n");
        const h = cliIo({ CAMELRUN_API_KEY: "k", CAMELRUN_URL: baseUrl }, true);
        const code = await main(["repo", sub, "repo_1", dir, "--from", "main", "--json"], h.io);
        assert.equal(code, 0);
        assert.equal(JSON.parse(h.getOut()).applied, 1);
        assert.equal(readFileSync(join(dir, "src/app.ts"), "utf8"), "export const v = 2;\n");
      }
    });
  });

  it("streams large files via --concurrency and writes progress to stderr", async () => {
    const dir = mkTempDir();
    writeFileSync(join(dir, "big.bin"), Buffer.alloc(320 * 1024, 0x55));
    writeFileSync(join(dir, "small.txt"), "hello\n");
    const uploaded: string[] = [];

    await withServer(async (req) => {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v2/repos") return Response.json({ repoId: "repo_stream", name: "t", lineage: "l", defaultRef: "refs/heads/main", commit: "c0" });
      if (req.method === "GET" && url.pathname.endsWith("/ls")) return Response.json({ commit: "c0", entries: [] });
      if (req.method === "PUT" && url.pathname.includes("/blobs/")) {
        uploaded.push(url.pathname.split("/").pop()!);
        await req.arrayBuffer();
        return Response.json({ hash: uploaded.at(-1), size: 320 * 1024, stored: true });
      }
      if (req.method === "POST" && url.pathname.endsWith("/write")) return Response.json({ commit: "c1", tree: "t1", changed: [], totalBytes: 0 });
      return Response.json({}, { status: 404 });
    }, async (baseUrl) => {
      const h = cliIo({ CAMELRUN_API_KEY: "k", CAMELRUN_URL: baseUrl }, true);
      const code = await main(["repo", "push", dir, "--concurrency", "4"], h.io);
      assert.equal(code, 0);
      assert.equal(uploaded.length, 1);
      assert.match(h.getOut(), /Pushed 2 file\(s\).*repo_stream/);
      assert.match(h.getErr(), /files,.*MB\/s/);
    });
  });
});
