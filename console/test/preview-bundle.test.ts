import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";

it("keeps console and ops entry JavaScript and module preloads within main's budgets", () => {
  const out = mkdtempSync(join(tmpdir(), "console-bundle-"));
  try {
    execFileSync("vite", ["build", "--config", "vite.config.ts", "--outDir", out, "--logLevel", "error"], {
      cwd: dirname(dirname(expect.getState().testPath!)),
      env: { ...process.env, NODE_ENV: "production", AGENT_RELEASE: "build-2056test" },
    });
    // main at 53c4958c2, plus Get started tracking in the shell (2026-12-17: a lazy chunk there could reload the page
    // after a deploy), plus the v3 session list the shell reads before any page loads the data client (about 1 kB).
    // Gzip each response separately.
    for (const [entry, maxFiles, maxGzip] of [["index", 11, 201_800], ["admin", 9, 155_022]] as const) {
      const html = readFileSync(join(out, entry + ".html"), "utf8");
      const files = [...html.matchAll(/(?:src|href)="\/console\/(assets\/[^"]+\.js)"/g)].map(match => readFileSync(join(out, match[1])));
      expect(files.length, entry).toBeGreaterThan(0);
      expect(files.length, entry).toBeLessThanOrEqual(maxFiles);
      expect(files.reduce((bytes, file) => bytes + gzipSync(file).length, 0), entry).toBeLessThanOrEqual(maxGzip);
      if (entry === "admin") expect(files.reduce((bytes, file) => bytes + file.length, 0)).toBeLessThanOrEqual(475_927);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 30_000);
