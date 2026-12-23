// Terminal live view: a grid of one cell per agent coloured by state, and counters ($ so far, running agents, p50
// time to first command, elapsed). On a TTY it redraws in place with ANSI; otherwise it prints one status line every
// 10 s (the per-agent lines come from the runner's log).

import { percentile } from "./metrics.mjs";

const ESC = "\x1b[";
const STATE_STYLE = {
  queued: { color: "90", glyph: "·", label: "queued" },
  launching: { color: "34", glyph: "■", label: "starting" },
  booting: { color: "36", glyph: "■", label: "booting" },
  running: { color: "33", glyph: "■", label: "running" },
  done: { color: "32", glyph: "■", label: "done" },
  failed: { color: "31", glyph: "✗", label: "failed" },
};

export function counters(records, monitor, startedAt, nowMs = Date.now()) {
  const by = { queued: 0, launching: 0, booting: 0, running: 0, done: 0, failed: 0 };
  for (const r of records) by[r.state] = (by[r.state] ?? 0) + 1;
  const firstTool = records.map((r) => r.usage?.firstToolMs).filter(Number.isFinite);
  return {
    by,
    spentUsd: monitor ? monitor.totalSpentUsd() : 0,
    inFlight: by.launching + by.booting + by.running,
    p50FirstToolMs: percentile(firstTool, 50),
    elapsedMs: startedAt !== null && startedAt !== undefined ? nowMs - startedAt : 0,
  };
}

export function formatStatus(c, { maxTotalUsd } = {}) {
  const sec = (ms) => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);
  return (
    `$${c.spentUsd.toFixed(6)}${maxTotalUsd ? ` / $${maxTotalUsd}` : ""} | in flight ${c.inFlight} (running ${c.by.running}) | ` +
    `done ${c.by.done} failed ${c.by.failed} queued ${c.by.queued} | p50 first command ${sec(c.p50FirstToolMs)} | elapsed ${sec(c.elapsedMs)}`
  );
}

export function renderGrid(records, width) {
  const cols = Math.max(10, Math.min(width, 100));
  const lines = [];
  for (let i = 0; i < records.length; i += cols) {
    lines.push(
      records
        .slice(i, i + cols)
        .map((r) => {
          const s = STATE_STYLE[r.state] ?? STATE_STYLE.queued;
          return `${ESC}${s.color}m${s.glyph}${ESC}0m`;
        })
        .join(""),
    );
  }
  return lines;
}

export function createLiveView({ n, model, tty, out, maxTotalUsd, columns = () => out.columns ?? 80 }) {
  let lastPlain = 0;
  let drawnLines = 0;
  const notes = [];
  if (tty) out.write(`${ESC}?25l`); // hide cursor
  return {
    tty,
    note(line) {
      notes.push(line);
      if (notes.length > 6) notes.shift();
    },
    render({ records, monitor, startedAt, final }) {
      const c = counters(records, monitor, startedAt);
      if (!tty) {
        const t = Date.now();
        if (final || t - lastPlain >= 10_000) {
          lastPlain = t;
          out.write(`[swarm] ${formatStatus(c, { maxTotalUsd })}\n`);
        }
        return;
      }
      const legend = Object.values(STATE_STYLE).map((s) => `${ESC}${s.color}m${s.glyph}${ESC}0m ${s.label}`).join("  ");
      const lines = [
        `${ESC}1mcamelRun swarm${ESC}0m  ${n} agents on ${model}`,
        formatStatus(c, { maxTotalUsd }),
        legend,
        ...renderGrid(records, columns() - 2),
        "",
        ...notes.map((l) => `${ESC}90m${l.slice(0, columns() - 1)}${ESC}0m`),
      ];
      let buf = drawnLines ? `${ESC}${drawnLines}F` : "";
      for (const l of lines) buf += `${ESC}2K${l}\n`;
      // Clear lines left over from a taller previous frame.
      for (let i = lines.length; i < drawnLines; i++) buf += `${ESC}2K\n`;
      if (drawnLines > lines.length) buf += `${ESC}${drawnLines - lines.length}F`;
      drawnLines = lines.length;
      out.write(buf);
    },
    close() {
      if (tty) out.write(`${ESC}?25h`);
    },
  };
}
