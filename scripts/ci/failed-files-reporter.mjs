// A node:test reporter for CI's v2-tests job. It:
// - appends each test file with a failure, relative to the working directory, one per line, to the file named by
//   LKGR_FAILED_FILES. The red-tip triage on `next` (.github/workflows/ci-red.yml) re-runs only these files.
// - prints "▷ <file>" as each test file starts (the spec reporter prints a test only when it ends).
// - watches for a file that stops making progress. node never times a whole file out (--test-timeout and per-test
//   timeouts bound tests and hooks only), so a file stuck outside a test (module load, a blocked event loop, process
//   exit) would hold the job silently until its 15-minute timeout. After TEST_FILE_WATCHDOG_WARN_S (default 300) with
//   no test event it names the running file and its process tree; after TEST_FILE_WATCHDOG_S (default 660) it also
//   marks the file failed and exits 1. A test is quiet until it ends, so the limit is the longest per-test timeout a
//   CI run uses (600 s: camelfs-large-delta-batches, camelfs-object-gc, the openai-agents-compat files) plus a minute;
//   the warning comes well above the longest quiet gap seen in CI (195 s) and early enough to land before the job
//   timeout. It runs in the parent process, so its timer fires whatever the test process is doing.
// Files are the runner's top-level file entries (a test's own `file` can be a helper module that holds its body).
// It writes synchronously because --test-force-exit can end the process before a reporter's stream is drained.
import { execFileSync } from "node:child_process";
import { appendFileSync, writeSync } from "node:fs";
import { relative, resolve } from "node:path";

const seconds = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);

// The ps lines of this process's descendants, as a tree.
function processTree() {
  try {
    const rows = execFileSync("ps", ["-eo", "pid=,ppid=,etimes=,stat=,args="], { encoding: "utf8", timeout: 5_000 })
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((cols) => cols.length >= 5);
    const lines = [];
    const walk = (pid, depth) => {
      for (const [child, ppid, etimes, stat, ...args] of rows) {
        if (ppid !== pid) continue;
        lines.push(`${"  ".repeat(depth)}${child} ${etimes}s ${stat} ${args.join(" ")}`.slice(0, 300));
        walk(child, depth + 1);
      }
    };
    walk(String(process.pid), 1);
    return lines.join("\n");
  } catch (err) {
    return `  (ps failed: ${err})`;
  }
}

export default async function* failedFiles(source) {
  const out = process.env.LKGR_FAILED_FILES;
  const seen = new Set();
  const markFailed = (file) => {
    if (!out || seen.has(file)) return;
    seen.add(file);
    appendFileSync(out, `${file}\n`);
  };
  const warnMs = seconds(process.env.TEST_FILE_WATCHDOG_WARN_S, 300) * 1000;
  const limitMs = seconds(process.env.TEST_FILE_WATCHDOG_S, 660) * 1000;
  const active = new Set();
  let lastEventAt = Date.now();
  let warned = false;
  const watchdog = setInterval(() => {
    const quietMs = Date.now() - lastEventAt;
    if (quietMs < Math.min(warnMs, limitMs) || (warned && quietMs < limitMs)) return;
    const files = active.size ? [...active].join(", ") : "(no file)";
    const fail = quietMs >= limitMs;
    writeSync(2, `\n${fail ? "✖" : "⚠"} watchdog: no test event for ${Math.round(quietMs / 1000)} s while running ${files}\n${processTree()}\n`);
    warned = true;
    if (!fail) return;
    for (const file of active) markFailed(file);
    process.exit(1);
  }, Math.min(5_000, warnMs, limitMs));
  watchdog.unref();
  try {
    for await (const event of source) {
      lastEventAt = Date.now();
      warned = false;
      const data = event.data ?? {};
      const file = data.file ? relative(process.cwd(), data.file) : undefined;
      // The runner's entry for a whole file: nesting 0, named by the file's path.
      const isFileEntry = file && data.nesting === 0 && typeof data.name === "string" && resolve(data.name) === resolve(data.file);
      if (isFileEntry && event.type === "test:dequeue" && !active.has(file)) {
        active.add(file);
        yield `▷ ${file}\n`;
      } else if (isFileEntry && event.type === "test:complete") {
        active.delete(file);
      }
      // A failure inside a helper module (a suite a .test file imports) belongs to the file that ran it.
      if (event.type === "test:fail" && file) markFailed(active.has(file) || active.size !== 1 ? file : [...active][0]);
    }
  } finally {
    clearInterval(watchdog);
  }
}
