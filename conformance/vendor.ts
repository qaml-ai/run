/**
 * The vendor repositories, at the versions vendors.json pins.
 *
 *   node --experimental-strip-types vendor.ts fetch <dir>   # clone each vendor repo at its tag into <dir>/<vendor>
 *                                                           # and check the tag still names the pinned commit
 *   node --experimental-strip-types vendor.ts bump          # pin the latest releases: vendors.json and package.json
 *
 * `bump` takes the latest npm release of each SDK and its git tag (`sdk-v<version>` for Anthropic, `v<version>` for
 * OpenAI), and the provider's newest `v*` tag. Then the weekly job installs, fetches, re-extracts the cases and runs.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadVendors, type Vendor } from "./extract.ts";

const HERE = new URL(".", import.meta.url).pathname;
const git = (args: string[], cwd?: string) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

/** The commit a tag names (peeled, for annotated tags). */
function tagCommit(repo: string, tag: string): string {
  const out = git(["ls-remote", "--tags", repo, `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  const lines = out.split("\n").filter(Boolean);
  const peeled = lines.find((l) => l.endsWith("^{}")) ?? lines[0];
  if (!peeled) throw new Error(`${repo}: no tag ${tag}`);
  return peeled.split("\t")[0]!;
}

function fetchAll(dir: string): void {
  for (const [name, v] of Object.entries(loadVendors())) {
    const dest = join(dir, name);
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    git(["clone", "--quiet", "--depth", "1", "--branch", v.tag, v.repo, dest]);
    const head = git(["rev-parse", "HEAD"], dest);
    if (head !== v.commit) throw new Error(`${name}: tag ${v.tag} is ${head}, vendors.json pins ${v.commit}`);
    console.log(`${name}: ${v.repo} ${v.tag} ${head}`);
  }
}

function latestNpm(pkg: string): string {
  return execFileSync("npm", ["view", pkg, "version"], { encoding: "utf8" }).trim();
}

function newestTag(repo: string): string {
  const tags = git(["ls-remote", "--tags", "--refs", repo])
    .split("\n")
    .map((l) => l.split("refs/tags/")[1] ?? "")
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  const key = (t: string) => t.slice(1).split(".").map(Number);
  tags.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
  });
  const last = tags.at(-1);
  if (!last) throw new Error(`${repo}: no release tag`);
  return last;
}

function bump(): void {
  const vendors = loadVendors();
  const pkgPath = join(HERE, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies: Record<string, string> };
  const tagFor: Record<string, (version: string) => string> = { anthropic: (v) => `sdk-v${v}`, openai: (v) => `v${v}` };
  for (const [name, v] of Object.entries(vendors) as Array<[string, Vendor]>) {
    const before = `${v.version} (${v.tag})`;
    if (tagFor[name]) {
      v.version = latestNpm(v.sdk);
      v.tag = tagFor[name]!(v.version);
      pkg.dependencies[v.sdk] = v.version;
    } else {
      v.tag = newestTag(v.repo);
      v.version = v.tag.slice(1);
    }
    v.commit = tagCommit(v.repo, v.tag);
    console.log(`${name}: ${before} → ${v.version} (${v.tag} ${v.commit.slice(0, 12)})`);
  }
  writeFileSync(join(HERE, "vendors.json"), JSON.stringify(vendors, null, 2) + "\n");
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "fetch" && arg) fetchAll(arg);
else if (cmd === "bump") bump();
else {
  console.error("usage: vendor.ts fetch <dir> | vendor.ts bump");
  process.exit(2);
}
