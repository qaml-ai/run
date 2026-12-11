import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, withTimeout } from "../../worker/src/lib/reliable.ts";

/** How long any one teardown step may take before it is reported as stuck and the next one runs. */
const TEARDOWN_STEP_MS = 30_000;

/** `p`, or a named DeadlineError once `ms` pass: a stuck step fails instead of hanging the test file. */
function within<T>(p: Promise<T>, what: string, ms = TEARDOWN_STEP_MS): Promise<T> {
  return withTimeout(p, ms, what);
}

/**
 * Runs every teardown step in the order given, each bounded, even when an earlier one fails or stalls, and reports
 * their errors together (a CleanupError naming the failed steps; lib/reliable.ts `cleanup`). A test file's `after`
 * hook used to stop at the first step that threw or never settled (the Worker's dispose, the daemons' stop, the temp
 * dir's removal), which left daemons, servers or pipes open and the test file's process alive until CI cancelled the
 * shard.
 */
export async function teardownAll(steps: Array<[string, () => unknown]>, stepMs = TEARDOWN_STEP_MS): Promise<void> {
  const stack = cleanup({ timeoutMs: stepMs, label: "teardown" });
  // The stack runs newest first; the steps are given in run order.
  for (const [what, step] of [...steps].reverse()) stack.defer(step, what);
  await stack.run();
}

/** Every process descended from `pid` (children before their parents' siblings), read from /proc. */
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  let entries: string[] = [];
  try { entries = readdirSync("/proc"); } catch { return []; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try { stat = readFileSync(`/proc/${name}/stat`, "utf8"); } catch { continue; }
    // "pid (comm) state ppid ...": comm may contain spaces and parentheses.
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (!Number.isInteger(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push(Number(name));
    children.set(ppid, list);
  }
  const out: number[] = [];
  const walk = (p: number) => {
    for (const c of children.get(p) ?? []) { walk(c); out.push(c); }
  };
  walk(pid);
  return out;
}

/**
 * Aborts the FUSE connections of mounts under `dir` (root only: /sys/fs/fuse/connections/N/abort is root's). A
 * request a killed daemon read but never answered leaves its caller in uninterruptible sleep, unkillable by PID; the
 * abort fails the request and lets it die. Without root the stuck process stays, but no handle of ours waits on it.
 */
function abortFuseConnections(dir: string): void {
  if (process.getuid?.() !== 0) return;
  let mountinfo = "";
  try { mountinfo = readFileSync("/proc/self/mountinfo", "utf8"); } catch { return; }
  for (const line of mountinfo.split("\n")) {
    // "id parent major:minor root mountpoint options ... - fstype source superoptions"
    const fields = line.split(" ");
    const sep = fields.indexOf("-");
    if (sep < 0 || !fields[sep + 1]?.startsWith("fuse")) continue;
    const mountPoint = fields[4]?.replace(/\\040/g, " ");
    if (!mountPoint?.startsWith(`${dir}/`)) continue;
    const minor = fields[2]?.split(":")[1];
    try { writeFileSync(`/sys/fs/fuse/connections/${minor}/abort`, "1"); } catch { /* already gone */ }
  }
}

function killPid(pid: number): void {
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

interface LocalDaemon {
  vmId: string;
  port: number;
  proxy: Server;
  proxyUrl: string;
  process: ChildProcess;
  generation: number;
}

interface HarnessOptions {
  binaryPath: string;
  dataDir: string;
  controlToken: string;
  readBlob: (vmId: string, hash: string) => Promise<Response>;
}

async function listen(server: Server): Promise<number> {
  // Match the daemon's Go HTTP server: workerd may reuse the connection after
  // a large commit, so Node's default five-second idle close would reset its POST.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("local test server has no address");
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  // A request still in flight (a daemon call the Worker gave up on) would hold close() open for good.
  server.closeAllConnections();
  await closed;
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const body = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(body);
}

/**
 * Stops a daemon and everything it started, by PID, and closes its stderr pipe. The daemon's own exit is not enough:
 * a tenant shell or a child it was forking runs in its own process group, can outlive it (blocked in the daemon's
 * FUSE mount, holding /dev/fuse open so the mount never aborts) and keeps the inherited stderr pipe open, which kept
 * the test file's process alive.
 */
async function stopProcess(process: ChildProcess, force: boolean): Promise<void> {
  const pid = process.pid;
  const running = () => process.exitCode === null && process.signalCode === null;
  try {
    if (pid && running()) {
      const exited = new Promise<void>((resolve) => process.once("exit", () => resolve()));
      // Its descendants first, while they are still linked to it.
      for (const child of descendants(pid)) killPid(child);
      if (!force) {
        process.kill("SIGTERM");
        await within(exited, "daemon exit after SIGTERM", 3_000).catch(() => {});
      }
      if (running()) {
        for (const child of descendants(pid)) killPid(child);
        killPid(pid);
        await within(exited, `daemon ${pid} exit after SIGKILL`, 10_000);
      }
    }
  } finally {
    process.stderr?.destroy();
  }
}

/** Each daemon has a fixed VM identity in its own egress proxy, like internalhost in production. */
export async function startLocalCamelfsHarness(options: HarnessOptions): Promise<{
  controlUrl: string;
  restartAll: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const daemons = new Map<string, Promise<LocalDaemon>>();
  const dataDirs: string[] = [];
  let nextDaemon = 0;
  let closing = false;

  async function launch(daemon: Omit<LocalDaemon, "process">): Promise<LocalDaemon> {
    const dataDir = join(options.dataDir, `container-data-${daemon.port}-${daemon.generation}`);
    dataDirs.push(dataDir);
    const process = spawn(options.binaryPath, [
      "--listen", `127.0.0.1:${daemon.port}`, "--data-dir", dataDir,
    ], {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...globalThis.process.env,
        CAMELFS_DAEMON_TOKEN: options.controlToken,
        HTTP_PROXY: daemon.proxyUrl,
        http_proxy: daemon.proxyUrl,
        HTTPS_PROXY: "",
        https_proxy: "",
        NO_PROXY: "",
        no_proxy: "",
      },
    });
    let spawnError: Error | undefined;
    process.on("error", (err) => { spawnError = err; });
    // Drain stderr without writing subprocess environments or request details into test output.
    process.stderr?.resume();
    const result = { ...daemon, process };
    const deadline = Date.now() + 10_000;
    try {
      while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (process.exitCode !== null || process.signalCode !== null) throw new Error("test daemon exited during startup");
        try {
          const response = await fetch(`http://127.0.0.1:${daemon.port}/healthz`, {
            headers: { "X-Camelfs-Daemon-Token": options.controlToken },
            signal: AbortSignal.timeout(1_000),
          });
          await response.body?.cancel();
          if (response.ok) return result;
        } catch { /* not listening yet */ }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("test daemon did not become healthy");
    } catch (err) {
      await stopProcess(process, true);
      throw err;
    }
  }

  async function createDaemon(vmId: string): Promise<LocalDaemon> {
    // This listener is bound to one VM by the harness. Neither a URL nor a header
    // supplied by the daemon can select another ContainerDO.
    const proxy = createServer(async (req, res) => {
      try {
        const target = new URL(req.url ?? "", "http://invalid.test");
        if (req.method === "POST" && target.hostname === "camelfs.internal" && target.pathname === "/objects/batch" && !target.search) {
          // The Worker's batch endpoint (CamelfsBlobGateway), framed the same way from single reads.
          let text = "";
          for await (const chunk of req) text += chunk;
          const hashes = (JSON.parse(text) as { hashes: string[] }).hashes;
          const parts: Buffer[] = [];
          for (const hash of hashes) {
            const blob = await options.readBlob(vmId, hash);
            const data = blob.ok ? Buffer.from(await blob.arrayBuffer()) : Buffer.alloc(0);
            const head = Buffer.alloc(73);
            head.write(hash, 0, "ascii");
            head[64] = blob.ok ? 0x31 : 0x30;
            head.writeBigUInt64BE(BigInt(data.length), 65);
            parts.push(head, data);
          }
          res.writeHead(200, { "Content-Type": "application/octet-stream", "X-Camelfs-Blob-Batch": "1" });
          res.end(Buffer.concat(parts));
          return;
        }
        const match = /^\/objects\/([a-f0-9]{64})$/.exec(target.pathname);
        if (req.method !== "GET" || target.protocol !== "http:" || target.hostname !== "camelfs.internal" ||
            target.port || target.username || target.password || target.search || !match) {
          res.writeHead(404); res.end(); return;
        }
        await sendResponse(res, await options.readBlob(vmId, match[1]!));
      } catch {
        res.writeHead(502); res.end("test blob gateway failed");
      }
    });
    const proxyPort = await listen(proxy);
    // Reserve an unused port without asking the daemon to share the router's port.
    const reservation = createServer();
    const port = await listen(reservation);
    await closeServer(reservation);
    try {
      return await launch({ vmId, port, proxy, proxyUrl: `http://127.0.0.1:${proxyPort}`, generation: ++nextDaemon });
    } catch (err) {
      await closeServer(proxy);
      throw err;
    }
  }

  function daemonFor(vmId: string): Promise<LocalDaemon> {
    let daemon = daemons.get(vmId);
    if (!daemon) {
      daemon = createDaemon(vmId);
      daemons.set(vmId, daemon);
    }
    return daemon;
  }

  // Daemon calls in flight. A call the Worker gave up on is cancelled, and close() cancels the rest: an unanswered
  // call's socket would otherwise keep the test file's process alive (a stuck child of a killed daemon can hold the
  // daemon's end open).
  const inflight = new Set<AbortController>();
  const control = createServer(async (req, res) => {
    if (closing) { res.writeHead(503); res.end(); return; }
    const upstream = new AbortController();
    inflight.add(upstream);
    res.once("close", () => { if (!res.writableEnded) upstream.abort(); });
    try {
      const vmHeader = req.headers["x-camel-vm-id"];
      const vmId = typeof vmHeader === "string" ? vmHeader : "__health_probe__";
      const daemon = await daemonFor(vmId);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const forwardHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && !["host", "connection", "content-length"].includes(name)) {
          forwardHeaders[name] = value;
        }
      }
      if (bytes.length > 0) forwardHeaders["content-length"] = String(bytes.length);
      await new Promise<void>((resolve, reject) => {
        const upReq = httpRequest(
          {
            hostname: "127.0.0.1",
            port: daemon.port,
            path: req.url ?? "/",
            method: req.method,
            headers: forwardHeaders,
            signal: upstream.signal,
            timeout: 0,
          },
          (upRes) => {
            let ended = false;
            upRes.on("end", () => {
              ended = true;
            });
            upRes.on("error", reject);
            upRes.on("close", () => {
              if (!ended) reject(new Error("upstream daemon response closed early"));
            });
            res.on("finish", resolve);
            res.on("error", reject);
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upReq.setTimeout(0);
        upReq.on("error", reject);
        if (bytes.length > 0) upReq.write(bytes);
        upReq.end();
      });
    } catch {
      if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end("test control proxy failed"); }
    } finally {
      inflight.delete(upstream);
    }
  });
  control.requestTimeout = 0;
  const controlPort = await listen(control);
  return {
    controlUrl: `http://127.0.0.1:${controlPort}`,
    async restartAll() {
      for (const [vmId, pending] of daemons) {
        const daemon = await pending;
        await stopProcess(daemon.process, true);
        daemons.set(vmId, launch({ ...daemon, generation: ++nextDaemon }));
        await daemons.get(vmId);
      }
    },
    /** Stops every daemon, closes every server and unmounts what the daemons left, each step bounded; never stops early. */
    async close() {
      closing = true;
      for (const call of inflight) call.abort();
      const steps: Array<[string, () => unknown]> = [];
      for (const [vmId, pending] of daemons) {
        steps.push([`stop the daemon for ${vmId}`, async () => {
          // launch() gives up on a daemon after 10 s and stops it itself; waiting the whole step bound here would
          // leave no time to stop one that did start.
          const daemon = await within(pending, `start of the daemon for ${vmId}`, 12_000).catch(() => undefined);
          if (!daemon) return;
          try {
            await stopProcess(daemon.process, false);
          } finally {
            await closeServer(daemon.proxy);
          }
        }]);
      }
      steps.push(["close the control server", () => closeServer(control)]);
      // A forced restart or a killed daemon leaves dead FUSE mounts. Unmount only this harness's paths.
      steps.push(["abort the daemons' FUSE connections", () => abortFuseConnections(options.dataDir)]);
      steps.push(["unmount the daemons' FUSE mounts", () => {
        for (const dataDir of dataDirs) {
          let vmDirs: string[] = [];
          try { vmDirs = readdirSync(dataDir); } catch { continue; }
          for (const vmDir of vmDirs) {
            for (const path of ["workspace", "state/lower", "state/ovstate"]) {
              try { execFileSync("fusermount3", ["-uz", join(dataDir, vmDir, path)], { stdio: "ignore", timeout: 10_000 }); }
              catch { /* already unmounted, or not a FUSE mount */ }
            }
          }
        }
      }]);
      await teardownAll(steps);
    },
  };
}
