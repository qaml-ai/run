// Client-side concurrency pool with paced starts. At most `concurrency` tasks run at once, starts are at least
// 1000 / rampPerSec ms apart, and `shouldLaunch()` is asked before every start: once it says no, nothing more starts
// and the pool waits for the tasks already running.

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * runPool({ items, concurrency, rampPerSec, task, shouldLaunch, now, sleep })
 *   task(item, index) -> Promise (its rejection is caught and returned in `errors`)
 *   shouldLaunch() -> null to go on, or a string reason to stop launching
 * Returns { launched, stopReason, errors }.
 */
export async function runPool({
  items,
  concurrency,
  rampPerSec = Infinity,
  task,
  shouldLaunch = () => null,
  now = () => Date.now(),
  sleep = sleepReal,
}) {
  if (!(concurrency >= 1)) throw new Error("runPool: concurrency must be >= 1");
  const gapMs = rampPerSec > 0 && Number.isFinite(rampPerSec) ? 1000 / rampPerSec : 0;
  const inFlight = new Set();
  const errors = [];
  let launched = 0;
  let stopReason = null;
  let nextStartAt = now();

  for (let i = 0; i < items.length; i++) {
    while (inFlight.size >= concurrency) await Promise.race(inFlight);
    const wait = nextStartAt - now();
    if (wait > 0) await sleep(wait);
    const reason = shouldLaunch();
    if (reason) {
      stopReason = reason;
      break;
    }
    nextStartAt = Math.max(nextStartAt, now()) + gapMs;
    const index = i;
    // The task starts now (synchronously up to its first await), so its start time is the paced time.
    const p = (async () => task(items[index], index))()
      .catch((err) => {
        errors.push({ index, error: err });
      })
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
    launched++;
  }
  await Promise.all(inFlight);
  return { launched, stopReason, errors };
}
