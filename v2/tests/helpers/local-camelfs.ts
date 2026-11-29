import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import { readdirSync } from "node:fs";
import { join } from "node:path";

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
  server.closeIdleConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const body = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(body);
}

async function stopProcess(process: ChildProcess, force: boolean): Promise<void> {
  if (!process.pid || process.exitCode !== null || process.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => process.kill("SIGKILL"), 3_000);
    process.once("exit", () => { clearTimeout(timeout); resolve(); });
    process.kill(force ? "SIGKILL" : "SIGTERM");
  });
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

  const control = createServer(async (req, res) => {
    if (closing) { res.writeHead(503); res.end(); return; }
    try {
      const vmHeader = req.headers["x-camel-vm-id"];
      const vmId = typeof vmHeader === "string" ? vmHeader : "__health_probe__";
      const daemon = await daemonFor(vmId);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && !["host", "connection", "content-length"].includes(name)) {
          headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
      }
      const response = await fetch(`http://127.0.0.1:${daemon.port}${req.url ?? "/"}`, {
        method: req.method,
        headers,
        body: bytes.length ? new Uint8Array(bytes) : undefined,
      });
      await sendResponse(res, response);
    } catch {
      res.writeHead(502); res.end("test control proxy failed");
    }
  });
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
    async close() {
      closing = true;
      for (const pending of daemons.values()) {
        const daemon = await pending.catch(() => undefined);
        if (!daemon) continue;
        await stopProcess(daemon.process, false);
        await closeServer(daemon.proxy);
      }
      await closeServer(control);
      // A forced restart leaves dead FUSE mounts. Unmount only this harness's paths.
      for (const dataDir of dataDirs) {
        let vmDirs: string[] = [];
        try { vmDirs = readdirSync(dataDir); } catch { continue; }
        for (const vmDir of vmDirs) {
          for (const path of ["workspace", "state/lower", "state/ovstate"]) {
            try { execFileSync("fusermount3", ["-uz", join(dataDir, vmDir, path)], { stdio: "ignore" }); }
            catch { /* already unmounted, or not a FUSE mount */ }
          }
        }
      }
    },
  };
}
