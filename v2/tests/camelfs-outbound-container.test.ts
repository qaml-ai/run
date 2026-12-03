import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const image = process.env.CAMELFS_TEST_CONTAINER_IMAGE;
const blobHash = (content: string) => createHash("sha256").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");

// Explicitly opt into Docker. Use a locally built Dockerfile.cf-container image;
// normal TS suites neither start Docker nor download a container image.
type Call = <T = { exitCode: number; stdout: string; stderr: string }>(lineage: string, action: string, body?: unknown) => Promise<T>;

/** Bundles the fixture worker and starts it in Miniflare with real containers; stops `lineages` when the test ends. */
async function startRuntime(t: import("node:test").TestContext, lineages: string[], name = "camelfs-real-outbound-test"): Promise<Call> {
  execFileSync("docker", ["image", "inspect", image!], { stdio: "pipe" });
  const dir = mkdtempSync(join(tmpdir(), "camelfs-real-outbound-"));
  let worker: Miniflare | undefined;
  let stopContainers: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stopContainers?.();
    } finally {
      try {
        await worker?.dispose();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const config = join(dir, "wrangler.json");
  const output = join(dir, "worker");
  writeFileSync(config, JSON.stringify({
    name,
    main: fileURLToPath(new URL("./fixtures/camelfs-outbound-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
  }));
  execFileSync(process.execPath, [
    join(ROOT, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--config", config, "--outdir", output,
  ], {
    cwd: ROOT,
    env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_SEND_METRICS: "false" },
    stdio: "pipe",
  });
  const runtime = worker = new Miniflare({
    workers: [{
      config: {
        name,
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: {
          mainModule: "camelfs-outbound-worker.js",
          modules: {
            "camelfs-outbound-worker.js": {
              type: "esm", contents: readFileSync(join(output, "camelfs-outbound-worker.js"), "utf8"),
            },
          },
        },
        exports: {
          CamelfsBlobGateway: { type: "worker" },
          TenantDO: { type: "durable-object", storage: "sqlite" },
          CamelfsEgressGateway: { type: "worker" },
          CamelfsLineageDO: { type: "durable-object", storage: "sqlite" },
          CamelfsContainerDO: {
            type: "durable-object", storage: "sqlite",
            container: { images: [{ name: "camelfs", image: image! }] },
          },
        },
        env: {
          CAMELFS_BACKEND: { type: "text", value: "cloudflare" },
          ALLOW_MOCK_MODELS: { type: "text", value: "1" },
          VAULT_SECRET: { type: "text", value: "fixture-vault" },
          CAMELFS_BUCKET: { type: "r2", name: "camelfs-real-outbound" },
          TENANT_DO: { type: "durable-object", worker: name, exportName: "TenantDO" },
          CAMELFS_LINEAGE_DO: { type: "durable-object", worker: name, exportName: "CamelfsLineageDO" },
          CAMELFS_CONTAINER_DO: { type: "durable-object", worker: name, exportName: "CamelfsContainerDO" },
        },
      },
    }],
    containerEngine: {
      localDocker: {
        socketPath: process.env.CAMELFS_TEST_DOCKER_SOCKET ?? "unix:///var/run/docker.sock",
        ...(process.env.CAMELFS_TEST_EGRESS_IMAGE ? { containerEgressInterceptorImage: process.env.CAMELFS_TEST_EGRESS_IMAGE } : {}),
      },
    },
    telemetry: { enabled: false },
  });
  const call: Call = async <T,>(lineage: string, action: string, body: unknown = {}) => {
    const res = await runtime.dispatchFetch(`http://fixture.test/_fixture/${lineage}/${action}`, {
      method: "POST", body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json() as Promise<T>;
  };
  // Stop through the production owner-driven path even if an assertion fails.
  stopContainers = async () => {
    for (const lineage of lineages) await call(lineage, "stop").catch(() => {});
  };
  return call;
}

test("V2-L4: real container curl is intercepted into its own durable lineage", {
  skip: image ? false : "set CAMELFS_TEST_CONTAINER_IMAGE to a local Dockerfile.cf-container image",
  timeout: 120_000,
}, async (t) => {
  const call = await startRuntime(t, ["alice", "bob"]);
  for (const lineage of ["alice", "bob"]) await call(lineage, "seed");
  const curl = async (lineage: string, hash: string, spoofLineage?: string) => {
    const result = await call(lineage, "curl", { hash, spoofLineage });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const aliceHash = blobHash("alice-private"), bobHash = blobHash("bob-private");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200");
  const upgraded = await call<{ tokenChanged: boolean; protocol: number }>("alice", "upgrade");
  assert.deepEqual(upgraded, { tokenChanged: true, protocol: 4 }, "warm legacy containers are replaced and authenticated");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200", "warm upgrade reinstalls the outbound interceptor");
  assert.equal(await curl("bob", bobHash), "bob-private\n200");
  assert.equal(await curl("alice", bobHash), "\n404");
  assert.equal(await curl("bob", aliceHash), "\n404");
  assert.equal(await curl("alice", bobHash, "bob"), "\n404", "tenant headers cannot replace the platform identity");
  assert.equal(await curl("alice", "f".repeat(64)), "\n404");
  await call("alice", "stop");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200", "interception is reinstalled after container restart");
});

// Side-by-side finding 2026-12-01: `networking: limited` with no allowed host still let `curl example.com` through.
// A limited VM starts with its internet off and only CamelfsEgressGateway forwards, for allowed hosts.
test("limited networking: allowed hosts are reachable, everything else is blocked (raw IPs, other ports, DNS)", {
  skip: image ? false : "set CAMELFS_TEST_CONTAINER_IMAGE to a local Dockerfile.cf-container image",
  timeout: 240_000,
}, async (t) => {
  const call = await startRuntime(t, ["carol", "dave"]);
  const curl = (url: string) => `curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' ${url}`;
  // carol: allowedHosts ["example.com"] (fixtures/camelfs-outbound-worker.ts); dave: unrestricted.
  const [httpsAllowed, httpAllowed, otherHost, subdomain, httpIp, httpsIp, otherPort, rawTcp, udpDns, sshPort, hostSpoof, pyHttps, nodeHttps] =
    await call<Array<{ exitCode: number; stdout: string; stderr: string }>>("carol", "shell", {
      commands: [
        curl("https://example.com/"),
        curl("http://example.com/"),
        curl("https://example.org/"),
        curl("https://www.example.com/"),
        curl("http://1.1.1.1/"),
        curl("https://1.1.1.1/"),
        curl("http://example.com:8080/"),
        "timeout 10 bash -c 'echo > /dev/tcp/1.1.1.1/53' && echo open",
        // A DNS query straight to a public resolver for a name that does not exist: the platform answers it with a
        // placeholder (a public resolver would say NXDOMAIN with no answer), so it never left the container.
        `timeout 10 python3 -c "import socket,os;n=('nx'+os.urandom(6).hex()+'.example.org').encode();q=bytes.fromhex('abcd01000001000000000000')+b''.join(bytes([len(p)])+p for p in n.split(b'.'))+bytes.fromhex('0000010001');s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(5);s.sendto(q,('8.8.8.8',53));r=s.recv(512);print('rcode',r[3]&15,'answers',int.from_bytes(r[6:8],'big'))"`,
        "timeout 10 bash -c 'echo > /dev/tcp/github.com/22' && echo open",
        // The TLS name is allowed but the Host header (what the gateway forwards to) is not.
        `curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' --connect-to example.org:443:example.com:443 https://example.org/`,
        // Runtimes with their own TLS stacks trust the interception CA too (the system bundle, NODE_EXTRA_CA_CERTS).
        `timeout 20 python3 -c "import urllib.request;print(urllib.request.urlopen('https://example.com/',timeout=15).status)"`,
        `timeout 20 node -e "fetch('https://example.com/').then(r=>console.log(r.status),e=>{console.error(e.cause??e);process.exit(1)})"`,
      ],
    });
  assert.equal(httpsAllowed!.stdout, "200", `HTTPS to an allowed host verifies through the interception CA: ${httpsAllowed!.stderr}`);
  assert.equal(httpAllowed!.stdout, "200", httpAllowed!.stderr);
  assert.equal(otherHost!.stdout, "403", "another host gets the gateway's 403");
  assert.equal(subdomain!.stdout, "403", "an exact host does not cover its subdomains");
  assert.equal(httpIp!.stdout, "403", "plain HTTP to an IP address is refused");
  assert.notEqual(httpsIp!.exitCode, 0, "HTTPS to an IP address has no route");
  assert.notEqual(otherPort!.stdout, "200", "other ports have no route");
  assert.ok(!rawTcp!.stdout.includes("open"), "raw TCP has no route");
  // Either no answer at all, or the platform's synthetic one: never the public resolver's NXDOMAIN.
  assert.ok(udpDns!.exitCode !== 0 || !/rcode 3 answers 0/.test(udpDns!.stdout), `DNS reached a public resolver: ${udpDns!.stdout}`);
  assert.ok(!sshPort!.stdout.includes("open"), "ssh (git over ssh) has no route");
  assert.equal(hostSpoof!.stdout, "403", "the forwarded host is checked, not the TLS server name");
  assert.equal(pyHttps!.stdout.trim(), "200", `Python verifies HTTPS through the interception CA: ${pyHttps!.stderr}`);
  assert.equal(nodeHttps!.stdout.trim(), "200", `Node verifies HTTPS through the interception CA: ${nodeHttps!.stderr}`);

  const [open] = await call<Array<{ exitCode: number; stdout: string; stderr: string }>>("dave", "shell", {
    commands: [curl("https://example.org/")],
  });
  assert.equal(open!.stdout, "200", `unrestricted VMs keep today's egress: ${open!.stderr}`);
});

// OpenAI's network.blocked_domains: open egress except the blocked hosts. The VM still starts with its internet off and
// every HTTP and HTTPS request goes through CamelfsEgressGateway, which refuses only the blocked hosts.
test("network denylist: every host but the blocked ones, through the gateway (HTTP and HTTPS only)", {
  skip: image ? false : "set CAMELFS_TEST_CONTAINER_IMAGE to a local Dockerfile.cf-container image",
  timeout: 240_000,
}, async (t) => {
  const call = await startRuntime(t, ["erin"], "camelfs-real-denylist-test");
  const curl = (url: string) => `curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' ${url}`;
  // erin: blockedHosts ["example.org"] (fixtures/camelfs-outbound-worker.ts).
  const [httpsOpen, httpOpen, httpsBlocked, httpBlocked, upperBlocked, subdomain, hostSpoof, blockedBody, httpIp, rawTcp, pyBlocked, nodeOpen] =
    await call<Array<{ exitCode: number; stdout: string; stderr: string }>>("erin", "shell", {
      commands: [
        curl("https://example.com/"),
        curl("http://example.com/"),
        curl("https://example.org/"),
        curl("http://example.org/"),
        curl("https://EXAMPLE.ORG./"),
        // An exact host does not cover its subdomains, as OpenAI's network entries.
        curl("https://www.example.org/"),
        // The TLS name is not blocked but the Host header (what the gateway forwards to) is.
        `curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' --connect-to example.org:443:example.com:443 -H 'Host: example.org' https://example.com/`,
        "curl --silent --max-time 15 https://example.org/",
        curl("http://1.1.1.1/"),
        "timeout 10 bash -c 'echo > /dev/tcp/1.1.1.1/53' && echo open",
        `timeout 20 python3 -c "import urllib.request,urllib.error
try:
  urllib.request.urlopen('https://example.org/',timeout=15)
except urllib.error.HTTPError as e:
  print(e.code)"`,
        `timeout 20 node -e "fetch('https://example.com/').then(r=>console.log(r.status),e=>{console.error(e.cause??e);process.exit(1)})"`,
      ],
    });
  assert.equal(httpsOpen!.stdout, "200", `HTTPS to another host goes through and verifies: ${httpsOpen!.stderr}`);
  assert.equal(httpOpen!.stdout, "200", httpOpen!.stderr);
  assert.equal(httpsBlocked!.stdout, "403", "a blocked host gets the gateway's 403");
  assert.equal(httpBlocked!.stdout, "403", "over plain HTTP too");
  assert.equal(upperBlocked!.stdout, "403", "case and a trailing dot do not get around it");
  assert.notEqual(subdomain!.stdout, "403", `a subdomain of a blocked host is not blocked: ${subdomain!.stdout} ${subdomain!.stderr}`);
  assert.equal(hostSpoof!.stdout, "403", "the forwarded host is checked, not the TLS server name");
  assert.match(blockedBody!.stdout, /blocked hosts \(example\.org\)/);
  assert.equal(httpIp!.stdout, "403", "raw IP addresses are refused (a denylist cannot be dodged by IP)");
  assert.equal(pyBlocked!.stdout.trim(), "403", `Python sees the gateway's 403: ${pyBlocked!.stderr}`);
  assert.equal(nodeOpen!.stdout.trim(), "200", `Node verifies HTTPS through the interception CA: ${nodeOpen!.stderr}`);
  assert.ok(!rawTcp!.stdout.includes("open"), "raw TCP has no route under a denylist either");
});

// Egress throughput: scripts/egress-bench.sh in a VM on limited networking (every request through
// CamelfsEgressGateway) and in one with direct internet, on the same host. Opt-in (it downloads ~100 MB from
// deb.debian.org): CAMELFS_TEST_EGRESS_BENCH=1. Prints the BENCH lines; it asserts only that every case ran.
test("egress throughput: limited networking against direct internet", {
  skip: image && process.env.CAMELFS_TEST_EGRESS_BENCH ? false : "set CAMELFS_TEST_CONTAINER_IMAGE and CAMELFS_TEST_EGRESS_BENCH=1",
  timeout: 900_000,
}, async (t) => {
  const call = await startRuntime(t, ["frank", "dave"], "camelfs-real-egress-bench-test");
  const script = readFileSync(fileURLToPath(new URL("../scripts/egress-bench.sh", import.meta.url)), "utf8");
  const command = `echo ${Buffer.from(script).toString("base64")} | base64 -d > /tmp/egress-bench.sh && bash /tmp/egress-bench.sh`;
  const rounds = Number(process.env.CAMELFS_TEST_EGRESS_BENCH_ROUNDS ?? 1);
  for (let round = 1; round <= rounds; round++) {
    for (const lineage of ["dave", "frank"]) {
      const [out] = await call<Array<{ exitCode: number; stdout: string; stderr: string }>>(lineage, "shell", { commands: [command] });
      const mode = lineage === "frank" ? "limited" : "direct";
      for (const line of out!.stdout.split("\n").filter((l) => l.startsWith("BENCH"))) console.log(`${mode.padEnd(8)} r${round} ${line}`);
      assert.doesNotMatch(out!.stdout, /FAILED/, `${mode}: ${out!.stdout}\n${out!.stderr}`);
    }
  }
});
