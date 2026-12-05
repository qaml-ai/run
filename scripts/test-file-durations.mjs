// A node:test reporter for scripts/sprite-ci: one line per test file, "sprite-ci-duration <file> <ms>". With
// --test-concurrency=1 the files run one after another, so a file's time is the wall time from the previous file's
// last top-level result to its own (its process start and imports included). A file's line is printed when the next
// file reports, and the rest at the run's summary (--test-force-exit can end the process before the stream ends).
// sprite-ci reads these lines from the shard logs and splits the next run's shards by them.
import { relative } from "node:path";

export default async function* fileDurations(source) {
  let last = performance.now();
  let current = null;
  const total = new Map();
  const line = (file) => `sprite-ci-duration\t${file}\t${Math.round(total.get(file))}\n`;
  const flush = function* () {
    for (const file of total.keys()) yield line(file);
    total.clear();
    current = null;
  };
  for await (const event of source) {
    if (event.type === "test:pass" || event.type === "test:fail") {
      if (event.data.nesting !== 0 || !event.data.file) continue;
      const now = performance.now();
      const file = relative(process.cwd(), event.data.file);
      if (current !== null && current !== file && total.has(current)) {
        yield line(current);
        total.delete(current);
      }
      current = file;
      total.set(file, (total.get(file) ?? 0) + (now - last));
      last = now;
    } else if ((event.type === "test:summary" && !event.data.file) || (event.type === "test:diagnostic" && event.data.nesting === 0 && /^tests \d/.test(event.data.message))) {
      yield* flush();
    }
  }
  yield* flush();
}
