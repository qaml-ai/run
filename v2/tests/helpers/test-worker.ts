/**
 * Starting a test Worker on a port nothing else can take first.
 *
 * Tests used to pick a port with listen(0) + close() and pass it to `unstable_startWorker`. Between that close and
 * workerd's bind, another listen(0) can be handed the same port, and miniflare's own loopback server (in this process,
 * bound before workerd) is one: the test then talks to that server, which answers every request without its secret
 * header with a plain-text "403 Forbidden" (swarm-core, CI run 48479581821; #1816). Port 0 lets workerd bind a
 * kernel-assigned port atomically, and `worker.url` reports it.
 */
import { unstable_startWorker } from "wrangler";

type StartWorkerOptions = Parameters<typeof unstable_startWorker>[0];
type DevServer = NonNullable<NonNullable<StartWorkerOptions["dev"]>["server"]>;

/**
 * `unstable_startWorker` on 127.0.0.1 and a kernel-assigned port. Read the origin with `(await worker.url).origin`.
 * `dev.server` takes everything but a port.
 */
export function startTestWorker(
  options: StartWorkerOptions & { dev?: { server?: Omit<DevServer, "port"> } },
): ReturnType<typeof unstable_startWorker> {
  return unstable_startWorker({
    ...options,
    dev: { ...options.dev, server: { hostname: "127.0.0.1", ...options.dev?.server, port: 0 } },
  });
}

/**
 * Waits for `GET <origin><path>` to answer 2xx, and throws with the last status and body (or network error) if it
 * never does, instead of falling through to a later, misleading failure.
 */
export async function waitForWorkerHealth(origin: string, { path = "/healthz", timeoutMs = 15_000 } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}${path}`);
      if (res.ok) return;
      last = `${res.status} ${(await res.text()).slice(0, 200)}`;
    } catch (err) {
      last = String(err);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`worker at ${origin} never answered ${path} with 2xx in ${timeoutMs} ms (last: ${last})`);
}
