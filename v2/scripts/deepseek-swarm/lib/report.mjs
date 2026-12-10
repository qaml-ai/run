// results.json + one static results.html (no external assets): headline, MEASURED vs COMPUTED table with badges, a
// timeline of agents running (inline SVG), a cost-per-agent histogram (inline SVG) and a sortable table of the audited
// packages. Nothing in the report carries the API key: records hold only ids, usage, answers and grades.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const fmtInt = (x) => Number(x).toLocaleString("en-US");
const usd = (x, dp) => (x === null || x === undefined ? "–" : `$${Number(x).toFixed(dp ?? (Math.abs(x) < 1 ? 6 : 2))}`);
const secs = (ms) => (ms === null || ms === undefined ? "–" : ms >= 120_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);

/** The headline: exact N and model; "projected" for any N above the measured N. */
export function headline(summary, comparison) {
  const n = summary.finished;
  const base =
    `${fmtInt(n)} sandboxed agents on ${summary.model} audited ${fmtInt(summary.success)} of ${fmtInt(n)} npm packages correctly ` +
    `for ${usd(summary.cost.totalUsd, 4)} in ${secs(summary.wallMs)} on camelRun (MEASURED).`;
  const proj = comparison.rows.find((r) => r.id === "camelrun-projected");
  const projected = proj ? `Projected to ${fmtInt(proj.n)} agents: ${usd(proj.totalUsd, 2)} (COMPUTED from the measured ${usd(summary.cost.perAgentUsd, 6)}/agent; projected, not measured).` : null;
  return { main: base, projected };
}

/** Histogram bins of per-agent cost. */
export function histogram(values, bins = 12) {
  const xs = values.filter(Number.isFinite);
  if (!xs.length) return [];
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  const width = hi > lo ? (hi - lo) / bins : 1;
  const out = Array.from({ length: hi > lo ? bins : 1 }, (_, i) => ({ from: lo + i * width, to: lo + (i + 1) * width, count: 0 }));
  for (const x of xs) out[Math.min(out.length - 1, Math.floor((x - lo) / width))].count++;
  return out;
}

/** An axis maximum for counts whose half is a whole number too (ticks at 0, max/2, max). */
export function niceMax(v) {
  if (v <= 2) return 2;
  if (v <= 10) return Math.ceil(v / 2) * 2;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

export function timelineSvg(ramp) {
  const W = 720;
  const H = 240;
  const m = { l: 44, r: 12, t: 12, b: 32 };
  if (!ramp.length) return `<p class="muted">No timeline: no agent was launched.</p>`;
  const tMax = Math.max(1, ramp[ramp.length - 1].tSec);
  const yMax = niceMax(Math.max(1, ...ramp.map((p) => p.running)));
  const x = (t) => m.l + (t / tMax) * (W - m.l - m.r);
  const y = (v) => H - m.b - (v / yMax) * (H - m.t - m.b);
  let d = `M${x(0)},${y(0)}`;
  for (const p of ramp) d += ` H${x(p.tSec).toFixed(1)} V${y(p.running).toFixed(1)}`;
  const line = d;
  d += ` H${x(tMax).toFixed(1)} V${y(0)} Z`;
  const yTicks = [0, yMax / 2, yMax];
  const xTicks = [0, tMax / 4, tMax / 2, (3 * tMax) / 4, tMax];
  const data = JSON.stringify(ramp.map((p) => [p.tSec, p.running, p.done])).replace(/</g, "\\u003c");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Agents running over time" data-ramp='${esc(data)}' data-x0="${m.l}" data-x1="${W - m.r}" data-tmax="${tMax}">
  ${yTicks.map((v) => `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${fmtInt(Math.round(v))}</text>`).join("")}
  ${xTicks.map((t) => `<text class="tick" x="${x(t)}" y="${H - m.b + 18}" text-anchor="middle">${t.toFixed(t < 10 ? 1 : 0)}s</text>`).join("")}
  <path class="area" d="${d}"/><path class="line" d="${line}"/>
  <line class="axis" x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}"/>
  <line class="cross" x1="0" x2="0" y1="${m.t}" y2="${y(0)}" visibility="hidden"/>
  <rect class="hit" x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}"/>
</svg>`;
}

export function histogramSvg(bins) {
  const W = 720;
  const H = 220;
  const m = { l: 44, r: 12, t: 12, b: 40 };
  if (!bins.length) return `<p class="muted">No cost data.</p>`;
  const yMax = niceMax(Math.max(...bins.map((b) => b.count)));
  const bw = (W - m.l - m.r) / bins.length;
  const y = (v) => H - m.b - (v / yMax) * (H - m.t - m.b);
  const bars = bins
    .map((b, i) => {
      const x0 = m.l + i * bw + 1;
      const w = Math.max(1, bw - 2);
      const top = y(b.count);
      const h = y(0) - top;
      const r = Math.min(4, w / 2, h);
      const path = h > 0 ? `M${x0},${y(0)} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x0 + w - r} Q${x0 + w},${top} ${x0 + w},${top + r} V${y(0)} Z` : "";
      return `<g class="bar"><title>${esc(`${usd(b.from, 6)} – ${usd(b.to, 6)}: ${b.count} agents`)}</title><rect class="hitbar" x="${m.l + i * bw}" y="${m.t}" width="${bw}" height="${y(0) - m.t}"/>${path ? `<path d="${path}"/>` : ""}</g>`;
    })
    .join("");
  const labels = [0, Math.floor(bins.length / 2), bins.length - 1]
    .map((i) => `<text class="tick" x="${m.l + i * bw + bw / 2}" y="${H - m.b + 18}" text-anchor="middle">${esc(usd(bins[i].from, 5))}</text>`)
    .join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cost per agent histogram">
  ${[0, yMax / 2, yMax].map((v) => `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${fmtInt(Math.round(v))}</text>`).join("")}
  ${bars}
  <line class="axis" x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}"/>
  ${labels}<text class="tick" x="${(W + m.l) / 2}" y="${H - 6}" text-anchor="middle">USD per agent (bin start)</text>
</svg>`;
}

const badge = (basis, projected) =>
  `<span class="badge ${basis === "MEASURED" ? "measured" : "computed"}">${basis}</span>${projected ? ` <span class="badge projected">projected</span>` : ""}`;

export function renderHtml({ summary, comparison, records, config }) {
  const h = headline(summary, comparison);
  const s = summary;
  const cmpRows = comparison.rows
    .map(
      (r) => `<tr><td>${badge(r.basis, r.projected)}</td><td>${esc(r.label)}</td><td class="num">${fmtInt(r.n)}</td><td class="num">${usd(r.totalUsd)}</td><td class="num">${usd(r.perAgentUsd, 6)}</td>
<td class="num">${r.wallMs ? secs(r.wallMs) : r.wallFloorMs ? `≥ ${secs(r.wallFloorMs)} <span class="muted">(floor)</span>` : "–"}</td>
<td class="src">${esc(r.source)}${r.checkedAt ? ` <span class="muted">checked ${esc(r.checkedAt)}</span>` : ""}${r.verify ? ` <span class="badge verify">verify</span>` : ""}${r.notes ? `<div class="muted">${esc(r.notes)}</div>` : ""}</td></tr>`,
    )
    .join("\n");
  const pkgRows = records
    .filter((r) => r.bucket)
    .map(
      (r) => `<tr><td class="num">${r.index}</td><td>${esc(r.name)}</td><td>${esc(r.version)}</td><td>${r.bucket === "success" ? "✓ success" : `✗ ${esc(r.bucket)}`}</td>
<td class="num" data-v="${r.riskScore ?? -1}">${r.riskScore ?? "–"}</td><td class="num" data-v="${r.usage?.costUsd ?? -1}">${usd(r.usage?.costUsd, 6)}</td>
<td class="num" data-v="${r.usage?.firstToolMs ?? -1}">${secs(r.usage?.firstToolMs)}</td><td>${esc(r.oneLine ?? (r.mismatches?.length ? r.mismatches.map((m) => `${m.field}: got ${m.got}, want ${m.want}`).join("; ") : r.error?.code ?? ""))}</td></tr>`,
    )
    .join("\n");
  const bucketList = Object.entries(s.buckets).filter(([, v]) => v).map(([k, v]) => `${esc(k)} ${v}`).join(" · ");
  const stat = (label, value, sub = "") => `<div class="stat"><div class="label">${label}</div><div class="value">${value}</div>${sub ? `<div class="muted">${sub}</div>` : ""}</div>`;
  const cc = s.usageCrossCheck;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>camelRun swarm results</title>
<style>
:root{color-scheme:light;--surface:#fcfcfb;--surface-2:#f3f2ee;--text:#0b0b0b;--text-2:#52514e;--muted:#898781;--grid:#e1e0d9;--axis:#c3c2b7;--series:#2a78d6;--series-fill:rgba(42,120,214,.18);--border:rgba(11,11,11,.10);--good:#006300;--bad:#d03b3b}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--surface:#1a1a19;--surface-2:#232322;--text:#f0efec;--text-2:#c3c2b7;--muted:#898781;--grid:#2c2c2a;--axis:#383835;--series:#3987e5;--series-fill:rgba(57,135,229,.22);--border:rgba(255,255,255,.10);--good:#0ca30c;--bad:#e66767}}
:root[data-theme="dark"]{color-scheme:dark;--surface:#1a1a19;--surface-2:#232322;--text:#f0efec;--text-2:#c3c2b7;--muted:#898781;--grid:#2c2c2a;--axis:#383835;--series:#3987e5;--series-fill:rgba(57,135,229,.22);--border:rgba(255,255,255,.10);--good:#0ca30c;--bad:#e66767}
*{box-sizing:border-box}body{margin:0;background:var(--surface);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1040px;margin:0 auto;padding:24px 16px 64px}h1{font-size:1.45rem;line-height:1.3;margin:0 0 8px}h2{font-size:1.05rem;margin:32px 0 8px}
.muted{color:var(--muted);font-size:.85em}.lede{color:var(--text-2);margin:0 0 4px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:16px 0}.stat{background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:10px 12px}.stat .label{color:var(--text-2);font-size:.8rem}.stat .value{font-size:1.25rem;font-variant-numeric:tabular-nums}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}table{border-collapse:collapse;width:100%;font-size:.88rem}th,td{border-bottom:1px solid var(--grid);padding:6px 8px;text-align:left;vertical-align:top}th{color:var(--text-2);font-weight:600;white-space:nowrap}th.sortable{cursor:pointer}th.sortable:hover{color:var(--text)}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.src{min-width:220px}
.badge{display:inline-block;border-radius:4px;padding:0 6px;font-size:.72rem;font-weight:700;letter-spacing:.03em;border:1px solid currentColor}.badge.measured{color:var(--good)}.badge.computed{color:var(--series)}.badge.projected{color:var(--text-2);border-style:dashed}.badge.verify{color:var(--bad)}
.chart{width:100%;height:auto;display:block}.chart .grid{stroke:var(--grid);stroke-width:1}.chart .axis{stroke:var(--axis);stroke-width:1}.chart .tick{fill:var(--muted);font-size:11px}
.chart .area{fill:var(--series-fill)}.chart .line{fill:none;stroke:var(--series);stroke-width:2}.chart .cross{stroke:var(--text-2);stroke-width:1;stroke-dasharray:3 3}.chart .hit,.chart .hitbar{fill:transparent}
.chart .bar path{fill:var(--series)}.chart .bar:hover path{opacity:.8}
.tip{position:fixed;pointer-events:none;background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:.8rem;display:none;z-index:2}
footer{margin-top:40px;color:var(--muted);font-size:.8rem}
</style></head>
<body><main>
<h1>${esc(h.main)}</h1>
${h.projected ? `<p class="lede">${esc(h.projected)}</p>` : ""}
<p class="muted">Model <code>${esc(s.model)}</code>, sandbox <code>${esc(s.instanceType)}</code>, ${fmtInt(s.requestedN)} requested, ${fmtInt(s.launched)} launched${config?.dryRun ? ". <strong>DRY RUN against the stub server: these numbers are fake.</strong>" : "."}${s.stopReason ? ` Stopped launching: ${esc(s.stopReason)}.` : ""}</p>

<div class="stats">
${stat(`Total cost ${badge("MEASURED")}`, usd(s.cost.totalUsd, 8), `VM ${usd(s.cost.vmUsdIncluded, 8)} included`)}
${stat("Per agent", usd(s.cost.perAgentUsd, 8))}
${stat("Success", `${fmtInt(s.success)}/${fmtInt(s.finished)}`, s.successRate === null ? "" : `${(s.successRate * 100).toFixed(1)}%`)}
${stat("Wall time", secs(s.wallMs), "first submit → last done")}
${stat("First command p50 / p95", `${secs(s.firstToolMs.p50)} / ${secs(s.firstToolMs.p95)}`, `max ${secs(s.firstToolMs.max)}`)}
${stat("VM boot p50 / p95", `${secs(s.vmBootMs.p50)} / ${secs(s.vmBootMs.p95)}`, esc(Object.entries(s.vmBootSource).map(([k, v]) => `${k} ${v}`).join(" · ")))}
</div>
<p class="muted">Outcomes: ${bucketList || "–"}. Tokens: ${fmtInt(s.tokens.input)} in (${fmtInt(s.tokens.cacheRead)} cache read), ${fmtInt(s.tokens.output)} out.
${cc?.available ? `Ledger (<code>/v2/usage?by=agent</code>): ${usd(cc.ledgerUsd, 8)} for ${cc.agentsFound}/${cc.agentsExpected} agents, delta ${usd(cc.deltaUsd, 8)}.` : `Ledger cross-check unavailable${cc?.reason ? `: ${esc(cc.reason)}` : ""}.`}</p>

<h2>What the same work costs elsewhere</h2>
<p class="muted"><span class="badge measured">MEASURED</span> comes from this run's RunRecord.usage. <span class="badge computed">COMPUTED</span> is arithmetic: the measured per-agent token counts and running time priced at published list prices (source and date on each row). A figure never mixes the two.</p>
<div class="scroll"><table><thead><tr><th>Basis</th><th>Platform</th><th class="num">N</th><th class="num">Total</th><th class="num">Per agent</th><th class="num">Wall time</th><th>Source</th></tr></thead><tbody>
${cmpRows}
</tbody></table></div>
<ul class="muted">${comparison.caveats.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>

<h2>Agents running over time ${badge("MEASURED")}</h2>
${timelineSvg(s.ramp)}

<h2>Cost per agent ${badge("MEASURED")}</h2>
${histogramSvg(histogram(s.cost.perAgent))}

<h2>Audited packages</h2>
<p class="muted">Graded against registry.npmjs.org (fileCount, unpackedSize, install scripts). Risk score and summary are the agent's own and not graded. Click a column to sort.</p>
<div class="scroll"><table id="pkgs"><thead><tr><th class="sortable num">#</th><th class="sortable">Package</th><th class="sortable">Version</th><th class="sortable">Result</th><th class="sortable num">Risk</th><th class="sortable num">Cost</th><th class="sortable num">First command</th><th>Summary / why it failed</th></tr></thead><tbody>
${pkgRows}
</tbody></table></div>
<footer>camelRun swarm runner · ${esc(config?.tag ?? "")} · generated ${esc(new Date().toISOString())}</footer>
</main>
<div class="tip" id="tip"></div>
<script>
(function(){
  var tip=document.getElementById("tip");
  document.querySelectorAll("svg[data-ramp]").forEach(function(svg){
    var data=JSON.parse(svg.getAttribute("data-ramp")),x0=+svg.dataset.x0,x1=+svg.dataset.x1,tmax=+svg.dataset.tmax,cross=svg.querySelector(".cross"),hit=svg.querySelector(".hit");
    hit.addEventListener("mousemove",function(e){
      var pt=svg.createSVGPoint();pt.x=e.clientX;pt.y=e.clientY;var p=pt.matrixTransform(svg.getScreenCTM().inverse());
      var t=Math.max(0,Math.min(tmax,(p.x-x0)/(x1-x0)*tmax)),best=data[0];
      for(var i=0;i<data.length;i++){if(data[i][0]<=t)best=data[i];}
      var cx=x0+best[0]/tmax*(x1-x0);cross.setAttribute("x1",cx);cross.setAttribute("x2",cx);cross.setAttribute("visibility","visible");
      tip.style.display="block";tip.style.left=(e.clientX+12)+"px";tip.style.top=(e.clientY-28)+"px";
      tip.textContent=best[0].toFixed(1)+" s: "+best[1]+" running, "+best[2]+" done";
    });
    hit.addEventListener("mouseleave",function(){tip.style.display="none";cross.setAttribute("visibility","hidden");});
  });
  var table=document.getElementById("pkgs");if(!table)return;
  table.querySelectorAll("th.sortable").forEach(function(th,col){
    var asc=true;th.addEventListener("click",function(){
      var body=table.tBodies[0],rows=[].slice.call(body.rows);
      rows.sort(function(a,b){var A=a.cells[col],B=b.cells[col],va=A.dataset.v!==undefined?+A.dataset.v:(A.classList.contains("num")?+A.textContent:A.textContent),vb=B.dataset.v!==undefined?+B.dataset.v:(B.classList.contains("num")?+B.textContent:B.textContent);return (va<vb?-1:va>vb?1:0)*(asc?1:-1);});
      rows.forEach(function(r){body.appendChild(r);});asc=!asc;
    });
  });
})();
</script>
</body></html>
`;
}

export function writeReport(dir, result) {
  const json = join(dir, "results.json");
  const html = join(dir, "results.html");
  const { summary, comparison, records, config } = result;
  writeFileSync(json, JSON.stringify({ generatedAt: new Date().toISOString(), config, summary, comparison, records }, null, 2) + "\n");
  writeFileSync(html, renderHtml(result));
  return { json, html };
}
