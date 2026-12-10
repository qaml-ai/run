#!/usr/bin/env node
// Builds packages-1000.txt: the top npm packages by downloads, pinned to the version that was `latest` on the day it
// ran, without anything over 20 MB unpacked (keeps the demo fast and cheap).
//
//   node generate-packages.mjs [--count 1000] [--candidates 1400] [--max-unpacked-mb 20] [--out packages-1000.txt]
//
// Sources (public, no credentials):
//   1. Candidate names: `npm-high-impact` (wooorm), its `lib/top-download.js` list of the most-downloaded packages,
//      read from the registry tarball as data (its strings are parsed, the file is never executed).
//   2. Ranking: last-month downloads from api.npmjs.org (bulk endpoint for unscoped names, one call per scoped name).
//   3. Version and size: registry.npmjs.org/<name>/latest (dist.unpackedSize, dist.fileCount).
// The output is committed so every rerun audits the same workload. Rerunning on another day gives another list.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const COUNT = Number(opt("count", 1000));
const CANDIDATES = Number(opt("candidates", 1400));
const MAX_BYTES = Number(opt("max-unpacked-mb", 20)) * 1024 * 1024;
const OUT = opt("out", join(here, "packages-1000.txt"));
const REGISTRY = "https://registry.npmjs.org";
const DOWNLOADS = "https://api.npmjs.org/downloads/point/last-month";

async function getJson(url, tries = 8) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch((e) => ({ ok: false, status: 0, e, headers: new Headers() }));
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    if (i >= tries) throw new Error(`GET ${url} -> ${res.status}`);
    // api.npmjs.org rate-limits; honour Retry-After (seconds), else back off exponentially (max 60 s).
    const retryAfter = Number(res.headers.get("retry-after"));
    await new Promise((r) => setTimeout(r, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(60_000, 1000 * 2 ** i)));
  }
}

/** Minimal ustar reader: the body of one named file from a .tar buffer. */
export function tarEntry(tar, wanted) {
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = tar.subarray(off, off + 100).toString("utf8").replace(/\0.*$/s, "");
    if (!name) return null;
    const prefix = tar.subarray(off + 345, off + 500).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(tar.subarray(off + 124, off + 136).toString("utf8").replace(/\0.*$/s, "").trim() || "0", 8);
    const full = prefix ? `${prefix}/${name}` : name;
    if (full === wanted) return tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** Package names from the module's source text: every single-quoted string in the exported array. Not executed. */
export function namesFromSource(src) {
  const body = src.slice(src.indexOf("["), src.lastIndexOf("]") + 1);
  return [...body.matchAll(/'((?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+)'/gi)].map((m) => m[1]);
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

async function main() {
  const meta = await getJson(`${REGISTRY}/npm-high-impact/latest`);
  const tgz = Buffer.from(await (await fetch(meta.dist.tarball, { signal: AbortSignal.timeout(30_000) })).arrayBuffer());
  const src = tarEntry(gunzipSync(tgz), "package/lib/top-download.js");
  if (!src) throw new Error("npm-high-impact tarball has no lib/top-download.js");
  const names = [...new Set(namesFromSource(src.toString("utf8")))].slice(0, CANDIDATES);
  console.error(`candidates: ${names.length} from npm-high-impact@${meta.version}`);

  const downloads = new Map();
  const unscoped = names.filter((n) => !n.startsWith("@"));
  const scoped = names.filter((n) => n.startsWith("@"));
  const batches = [];
  for (let i = 0; i < unscoped.length; i += 128) batches.push(unscoped.slice(i, i + 128));
  await pool(batches, 2, async (batch) => {
    const j = await getJson(`${DOWNLOADS}/${batch.join(",")}`);
    for (const n of batch) downloads.set(n, j?.[n]?.downloads ?? 0);
  });
  // Scoped names have no bulk endpoint: one at a time, 300 ms apart, to stay under api.npmjs.org's rate limit.
  await pool(scoped, 1, async (n, i) => {
    const j = await getJson(`${DOWNLOADS}/${n}`);
    downloads.set(n, j?.downloads ?? 0);
    if (i % 50 === 0) console.error(`scoped downloads ${i}/${scoped.length}`);
    await new Promise((r) => setTimeout(r, 300));
  });
  const ranked = names.filter((n) => downloads.get(n) > 0).sort((a, b) => downloads.get(b) - downloads.get(a));

  const picked = [];
  const excluded = { tooBig: [], noDist: [] };
  for (let i = 0; i < ranked.length && picked.length < COUNT; i += 50) {
    const chunk = ranked.slice(i, i + 50);
    const docs = await pool(chunk, 10, (n) => getJson(`${REGISTRY}/${n.replace("/", "%2f")}/latest`));
    chunk.forEach((n, k) => {
      const d = docs[k];
      const size = d?.dist?.unpackedSize;
      if (!d?.version || !Number.isFinite(size) || !Number.isFinite(d?.dist?.fileCount)) excluded.noDist.push(n);
      else if (size > MAX_BYTES) excluded.tooBig.push(`${n}@${d.version} (${(size / 1048576).toFixed(1)} MB)`);
      else if (picked.length < COUNT) picked.push(`${n}@${d.version}`);
    });
  }
  if (picked.length < COUNT) throw new Error(`only ${picked.length} packages qualified; raise --candidates`);

  const today = new Date().toISOString().slice(0, 10);
  const header = [
    `# Top ${COUNT} npm packages by last-month downloads, pinned to their latest version on ${today}.`,
    `# Generated by generate-packages.mjs on ${today}. Candidates: npm-high-impact@${meta.version} lib/top-download.js (first ${names.length}).`,
    `# Ranked by api.npmjs.org/downloads/point/last-month; versions and sizes from registry.npmjs.org/<name>/latest.`,
    `# Excluded: ${excluded.tooBig.length} over ${MAX_BYTES / 1048576} MB unpacked${excluded.tooBig.length ? ` (${excluded.tooBig.join(", ")})` : ""}; ${excluded.noDist.length} without dist.unpackedSize/fileCount${excluded.noDist.length ? ` (${excluded.noDist.join(", ")})` : ""}.`,
    `# One name@version per line, most downloaded first.`,
  ];
  writeFileSync(OUT, header.join("\n") + "\n" + picked.join("\n") + "\n");
  console.error(`wrote ${picked.length} to ${OUT}; excluded ${excluded.tooBig.length} too big, ${excluded.noDist.length} without dist sizes`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`generate-packages: ${err.message}`);
    process.exit(1);
  });
}
