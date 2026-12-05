#!/usr/bin/env node
// Replays a day's merges to main through an LKGR "next" branch (docs/operations/ci-lkgr-simulation.md).
//
//   node docs/operations/ci-lkgr-simulation/simulate.mjs [--day 2026-12-03] [--flake 0.07] [--break 0.06]
//        [--rerun 3] [--culprit 4] [--revert 1] [--together] [--trials 5000] [--seed 1] [--json]
//
// Model, per trial:
// - Each merge lands on `next` at its real main timestamp (inputs.json). It is a breaker with probability --break:
//   it fails the full suite, deterministically, until it is reverted.
// - CI runs the full suite on the tip of `next`: one run going, one pending (a GitHub concurrency group without
//   cancel-in-progress: a newer pending tip replaces the older one). A run's duration is drawn from the measured
//   main push runs. When a run ends, the next one starts at once on the newest tip, if there is an untested one.
// - A run is red when its tip holds a breaker that is not yet reverted, or else with probability --flake.
// - Green: main fast-forwards to the run's tip.
// - Red: the failing files are re-run alone (--rerun minutes). A flake passes the re-run and main fast-forwards to
//   that tip. A real failure goes on to the culprit finder: the failing files at every commit of the blame range
//   (main..tip), in parallel (--culprit minutes); then the culprit is reverted on `next` (--revert minutes). A run is
//   not started on a tip that holds a culprit already found and not yet reverted. With --together the re-run and the
//   culprit finder start together (max of the two, not the sum).
// Time to main of a commit: from its merge into `next` to the fast-forward of main past it. Reverted commits are left
// out of it and counted as reverts.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "true"]);
    return acc;
  }, []),
);
const day = args.day ?? "2026-12-03";
const pFlake = Number(args.flake ?? 0.07);
const pBreak = Number(args.break ?? 0.06);
const rerunS = Number(args.rerun ?? 3) * 60;
const culpritS = Number(args.culprit ?? 4) * 60;
const revertS = Number(args.revert ?? 1) * 60;
// --together: the re-run and the culprit finder start at once when a run goes red (one step, not two).
const together = args.together === "true";
const trials = Number(args.trials ?? 5000);
let seed = Number(args.seed ?? 1) >>> 0;

const inputs = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "inputs.json"), "utf8"));
const merges = inputs.merges[day];
if (!merges) throw new Error(`no merges for ${day} in inputs.json (have ${Object.keys(inputs.merges).join(", ")})`);
const durations = inputs.ciSeconds.samples;

// mulberry32: a small seeded PRNG, so a run is reproducible.
function rand() {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const draw = () => durations[Math.floor(rand() * durations.length)];

function trial() {
  // commits on next, in order: { t, merge: bool, breaker: bool, revertedAt: index of its revert or Infinity }
  const next = [];
  const arrivals = merges.map((m) => ({ t: m.t, kind: "merge" }));
  const events = []; // { t, kind: "revert", of } and { t, kind: "rerun", tip, flake }
  let mainIdx = -1; // index of the last commit on main
  let testedIdx = -1; // newest tip a full run started on
  let running = null; // { end, tip }
  const found = new Set(); // breakers identified and not yet reverted
  const out = { stalls: 0, runs: 0, red: 0, flakes: 0, realReds: 0, reverts: 0, targeted: 0, batch: [], ttm: [], stallS: 0 };
  let stallFrom = null;

  const liveBreaker = (tip) => {
    for (let i = mainIdx + 1; i <= tip; i++) if (next[i].breaker && next[i].revertedAt > tip) return i;
    return -1;
  };
  const advanceMain = (tip, now) => {
    if (tip <= mainIdx) return;
    for (let i = mainIdx + 1; i <= tip; i++) if (next[i].merge && next[i].revertedAt === Infinity) out.ttm.push(now - next[i].t);
    mainIdx = tip;
    if (stallFrom !== null) { out.stallS += now - stallFrom; stallFrom = null; }
  };
  const maybeStart = (now) => {
    if (running || next.length - 1 <= testedIdx) return;
    const tip = next.length - 1;
    for (const b of found) if (b <= tip && next[b].revertedAt > tip) return; // wait for the revert
    const newMerges = next.slice(testedIdx + 1, tip + 1).filter((c) => c.merge).length;
    out.batch.push(newMerges);
    testedIdx = tip;
    running = { end: now + draw(), tip };
    out.runs++;
  };

  let ai = 0;
  for (;;) {
    const tA = ai < arrivals.length ? arrivals[ai].t : Infinity;
    const tR = running ? running.end : Infinity;
    const tE = events.length ? Math.min(...events.map((e) => e.t)) : Infinity;
    const now = Math.min(tA, tR, tE);
    if (now === Infinity) break;
    if (now === tA) {
      next.push({ t: tA, merge: true, breaker: rand() < pBreak, revertedAt: Infinity });
      ai++;
    } else if (now === tR) {
      const { tip } = running;
      running = null;
      const b = liveBreaker(tip);
      if (b >= 0) {
        out.red++; out.realReds++;
        if (stallFrom === null) { stallFrom = now; out.stalls++; }
        if (!found.has(b) && next[b].revertedAt === Infinity && !events.some((e) => e.kind === "revert" && e.of === b)) {
          out.targeted += 1 + (tip - mainIdx); // the re-run, then the failing files at each commit of the blame range
          const foundAt = now + (together ? Math.max(rerunS, culpritS) : rerunS + culpritS);
          events.push({ t: foundAt + revertS, kind: "revert", of: b });
          events.push({ t: foundAt, kind: "found", of: b });
        }
      } else if (rand() < pFlake) {
        out.red++; out.flakes++; out.targeted++;
        if (stallFrom === null) { stallFrom = now; out.stalls++; }
        events.push({ t: now + rerunS, kind: "rerun", tip });
      } else advanceMain(tip, now);
    } else {
      const i = events.findIndex((e) => e.t === now);
      const e = events.splice(i, 1)[0];
      if (e.kind === "found") found.add(e.of);
      else if (e.kind === "revert") {
        next.push({ t: now, merge: false, breaker: false, revertedAt: Infinity });
        next[e.of].revertedAt = next.length - 1;
        found.delete(e.of);
        out.reverts++;
      } else if (e.kind === "rerun") {
        // A flake passes its re-run; main moves unless a real failure in the same range holds it.
        if (liveBreaker(e.tip) < 0) advanceMain(e.tip, now);
      }
    }
    maybeStart(now);
  }
  return out;
}

const pct = (xs, p) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

const all = { stalls: [], runs: [], red: [], flakes: [], realReds: [], reverts: [], targeted: [], stallS: [], batch: [], ttm: [], ttmP90: [], left: [] };
for (let i = 0; i < trials; i++) {
  const r = trial();
  for (const k of ["stalls", "runs", "red", "flakes", "realReds", "reverts", "targeted", "stallS"]) all[k].push(r[k]);
  all.batch.push(...r.batch);
  all.ttm.push(...r.ttm);
  all.ttmP90.push(pct(r.ttm, 0.9));
}
const min = (s) => Math.round((s / 60) * 10) / 10;
const result = {
  day, merges: merges.length, trials,
  params: { together, flake: pFlake, break: pBreak, rerunMin: rerunS / 60, culpritMin: culpritS / 60, revertMin: revertS / 60 },
  fullRuns: { mean: mean(all.runs), p10: pct(all.runs, 0.1), p90: pct(all.runs, 0.9) },
  batch: { mean: Math.round(mean(all.batch) * 100) / 100, p50: pct(all.batch, 0.5), p90: pct(all.batch, 0.9), max: all.batch.reduce((a, b) => Math.max(a, b), 0) },
  timeToMainMin: { p50: min(pct(all.ttm, 0.5)), p90: min(pct(all.ttm, 0.9)), p99: min(pct(all.ttm, 0.99)), dayP90OfP90s: min(pct(all.ttmP90, 0.9)) },
  redRuns: { mean: mean(all.red), flaky: mean(all.flakes), real: mean(all.realReds) },
  reverts: { mean: mean(all.reverts), p90: pct(all.reverts, 0.9) },
  stalls: { mean: mean(all.stalls), p90: pct(all.stalls, 0.9) },
  stallMinutesPerDay: { mean: min(mean(all.stallS)), p90: min(pct(all.stallS, 0.9)) },
  targetedRuns: { mean: mean(all.targeted) },
};
if (args.json) console.log(JSON.stringify(result));
else console.log(JSON.stringify(result, null, 2));
