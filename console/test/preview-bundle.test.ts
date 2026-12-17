import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";

it("keeps the preview-off production entry and its module preloads within main's budget", () => {
  const out = mkdtempSync(join(tmpdir(), "console-bundle-"));
  try {
    execFileSync("vite", ["build", "--config", "vite.config.ts", "--outDir", out, "--logLevel", "error"], {
      cwd: dirname(dirname(expect.getState().testPath!)),
      env: { ...process.env, NODE_ENV: "production", AGENT_RELEASE: "build-2056test" },
    });
    const html = readFileSync(join(out, "index.html"), "utf8");
    const files = [...html.matchAll(/(?:src|href)="\/console\/(assets\/[^"]+\.js)"/g)].map(match => match[1]);
    // main at 53c4958c2, gzip each response separately.
    expect(files.length).toBeGreaterThan(0);
    expect(files.length).toBeLessThanOrEqual(11);
    expect(files.reduce((bytes, file) => bytes + gzipSync(readFileSync(join(out, file))).length, 0)).toBeLessThanOrEqual(200_310);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 30_000);
