import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fetch as mfFetch, Miniflare, Response as MfResponse, type Request as MfRequest } from "miniflare";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const image = process.env.CAMELFS_TEST_CONTAINER_IMAGE;
const blobHash = (content: string) => createHash("sha256").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");

// Explicitly opt into Docker. Use a locally built Dockerfile.cf-container image;
// normal TS suites neither start Docker nor download a container image.
type Call = <T = { exitCode: number; stdout: string; stderr: string }>(lineage: string, action: string, body?: unknown) => Promise<T>;

/** Bundles the fixture worker and starts it in Miniflare with real containers; stops `lineages` when the test ends. */
async function startRuntime(
  t: import("node:test").TestContext,
  lineages: string[],
  name = "camelfs-real-outbound-test",
  /** The Worker's own outbound fetches (the egress gateway's): seen here first. */
  outbound?: (request: MfRequest) => Promise<MfResponse>,
): Promise<Call> {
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
      ...(outbound ? { dev: { outboundService: { type: "fetcher" as const, handler: (req: MfRequest) => outbound(req) } } } : {}),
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
  const upgraded = await call<{ tokenChanged: boolean; protocol: number; current: number }>("alice", "upgrade");
  assert.ok(upgraded.current > 2, `the Worker's DAEMON_PROTOCOL is newer than the legacy 2 the fixture plants: ${upgraded.current}`);
  assert.deepEqual(upgraded, { tokenChanged: true, protocol: upgraded.current, current: upgraded.current },
    "warm legacy containers are replaced and authenticated on the current daemon protocol");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200", "warm upgrade reinstalls the outbound interceptor");
  assert.equal(await curl("bob", bobHash), "bob-private\n200");
  assert.equal(await curl("alice", bobHash), "\n404");
  assert.equal(await curl("bob", aliceHash), "\n404");
  assert.equal(await curl("alice", bobHash, "bob"), "\n404", "tenant headers cannot replace the platform identity");
  assert.equal(await curl("alice", "f".repeat(64)), "\n404");
  await call("alice", "stop");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200", "interception is reinstalled after container restart");
});

// Raw TCP (not HTTP or HTTPS) to a public DNS resolver: a DNS query over TCP to 1.1.1.1:53. Prints "answered" only
// when the resolver's reply (same query ID) comes back. Locally the egress sidecar (cloudflare/proxy-everything)
// TPROXYs every TCP port to its own listener, so the connect itself succeeds on any kernel, with or without xt_socket
// (checked 2026-12-03 on a sprite with the nftables shim and on a kernel with CONFIG_NETFILTER_XT_MATCH_SOCKET=y);
// what "no route" means is that nothing reaches the destination and nothing comes back from it.
const RAW_TCP_DNS = `timeout 15 python3 -c "import socket,struct,os
q=os.urandom(2)+bytes.fromhex('01000001000000000000')+b'\\x07example\\x03com\\x00'+bytes.fromhex('00010001')
try:
  s=socket.create_connection(('1.1.1.1',53),timeout=5);s.settimeout(5);s.sendall(struct.pack('>H',len(q))+q);r=s.recv(4096)
  print('answered' if len(r)>=4 and r[2:4]==q[:2] else 'no answer',len(r))
except Exception as e:
  print('no answer',type(e).__name__)"`;
// The same for ssh (git over ssh): an SSH server speaks first, so its banner ("SSH-2.0-...") is the proof it was reached.
// It has no positive control below: test hosts may block outbound port 22 themselves (Fly sprites answered nothing).
const SSH_BANNER = "timeout 10 bash -c 'exec 3<>/dev/tcp/github.com/22 && head -c 8 <&3'";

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
        RAW_TCP_DNS,
        // A DNS query straight to a public resolver for a name that does not exist: the platform answers it with a
        // placeholder (a public resolver would say NXDOMAIN with no answer), so it never left the container.
        `timeout 10 python3 -c "import socket,os;n=('nx'+os.urandom(6).hex()+'.example.org').encode();q=bytes.fromhex('abcd01000001000000000000')+b''.join(bytes([len(p)])+p for p in n.split(b'.'))+bytes.fromhex('0000010001');s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(5);s.sendto(q,('8.8.8.8',53));r=s.recv(512);print('rcode',r[3]&15,'answers',int.from_bytes(r[6:8],'big'))"`,
        SSH_BANNER,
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
  assert.ok(!rawTcp!.stdout.includes("answered"), `raw TCP has no route: ${rawTcp!.stdout} ${rawTcp!.stderr}`);
  // Either no answer at all, or the platform's synthetic one: never the public resolver's NXDOMAIN.
  assert.ok(udpDns!.exitCode !== 0 || !/rcode 3 answers 0/.test(udpDns!.stdout), `DNS reached a public resolver: ${udpDns!.stdout}`);
  assert.ok(!sshPort!.stdout.includes("SSH-"), `ssh (git over ssh) has no route: ${sshPort!.stdout} ${sshPort!.stderr}`);
  assert.equal(hostSpoof!.stdout, "403", "the forwarded host is checked, not the TLS server name");
  assert.equal(pyHttps!.stdout.trim(), "200", `Python verifies HTTPS through the interception CA: ${pyHttps!.stderr}`);
  assert.equal(nodeHttps!.stdout.trim(), "200", `Node verifies HTTPS through the interception CA: ${nodeHttps!.stderr}`);

  const [open, openRawTcp] = await call<Array<{ exitCode: number; stdout: string; stderr: string }>>("dave", "shell", {
    commands: [curl("https://example.org/"), RAW_TCP_DNS],
  });
  assert.equal(open!.stdout, "200", `unrestricted VMs keep today's egress: ${open!.stderr}`);
  assert.match(openRawTcp!.stdout, /answered/, `the raw TCP probe gets its answer with direct internet: ${openRawTcp!.stdout} ${openRawTcp!.stderr}`);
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
        RAW_TCP_DNS,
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
  assert.ok(!rawTcp!.stdout.includes("answered"), `raw TCP has no route under a denylist either: ${rawTcp!.stdout} ${rawTcp!.stderr}`);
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

// Byte integrity through the egress path (pilot, 2026-12-03: apt through limited networking got one .deb in 6-15 runs
// with the right size and an 8-80 KiB region holding bytes of a later offset of the same file). A slow, pipelining
// reader (tests/fixtures/egress-integrity-client.py) fetches bodies whose every 8-byte word names its own offset, over
// HTTP and HTTPS, through the real container, its egress sidecar and CamelfsEgressGateway; the gateway's origin is this
// process (Miniflare's outbound service). Opt-in: CAMELFS_TEST_EGRESS_INTEGRITY=1 (CAMELFS_TEST_EGRESS_INTEGRITY_FILES
// bodies per case, default 60, ~90 MB).
test("egress integrity: slow, pipelining readers get every byte in order through the gateway", {
  skip: image && process.env.CAMELFS_TEST_EGRESS_INTEGRITY ? false : "set CAMELFS_TEST_CONTAINER_IMAGE and CAMELFS_TEST_EGRESS_INTEGRITY=1",
  timeout: 3_600_000,
}, async (t) => {
  const bodies = new Map<string, Buffer>();
  const pattern = (tag: number, size: number): Buffer => {
    const buf = Buffer.alloc(Math.ceil(size / 8) * 8);
    const base = BigInt(tag) << 40n;
    for (let i = 0; i < buf.length; i += 8) buf.writeBigUInt64BE(base | BigInt(i), i);
    return buf.subarray(0, size);
  };
  let served = 0;
  const call = await startRuntime(t, ["carol"], "camelfs-real-egress-integrity-test", async (req) => {
    const url = new URL(req.url);
    const m = /^\/blob\/(\d+)\/(\d+)\/(\d+)$/.exec(url.pathname);
    if (url.hostname === "example.com" && m) {
      const [seed, n, size] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const key = url.pathname;
      let body = bodies.get(key);
      if (!body) bodies.set(key, body = pattern((seed << 12) | n, size));
      served++;
      // Streamed in irregular pieces with pauses, as a distant origin's body arrives.
      let at = 0, piece = n;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (at >= body!.length) return controller.close();
          piece = (piece * 1103515245 + 12345) & 0x7fffffff;
          const len = 1 + (piece % 65536);
          controller.enqueue(new Uint8Array(body!.subarray(at, at += len)));
          if (piece % 7 === 0) await new Promise((r) => setTimeout(r, piece % 5));
        },
      });
      return new MfResponse(stream as never, { status: 200, headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) } });
    }
    return mfFetch(req);
  });
  const client = readFileSync(fileURLToPath(new URL("./fixtures/egress-integrity-client.py", import.meta.url)), "utf8");
  const install = `echo ${Buffer.from(client).toString("base64")} | base64 -d > /tmp/eic.py`;
  const files = Number(process.env.CAMELFS_TEST_EGRESS_INTEGRITY_FILES ?? 60);
  const rounds = Number(process.env.CAMELFS_TEST_EGRESS_INTEGRITY_ROUNDS ?? 1);
  // [scheme, pipeline depth, SO_RCVBUF, pause in ms every 4 reads]
  const cases: Array<[string, number, number, number]> = [
    ["http", 1, 16384, 2], ["http", 5, 16384, 2], ["https", 1, 16384, 2], ["https", 5, 16384, 2], ["http", 5, 0, 0], ["https", 5, 0, 0],
  ];
  const failures: string[] = [];
  let seed = 1;
  for (let round = 1; round <= rounds; round++) {
    for (const [scheme, depth, rcvbuf, delay] of cases) {
      const [out] = await call<Array<{ exitCode: number; stdout: string; stderr: string }>>("carol", "shell", {
        commands: [`${install} && timeout 1800 python3 /tmp/eic.py ${scheme} example.com ${files} ${depth} ${rcvbuf} ${delay} ${seed++}`],
      });
      for (const line of out!.stdout.split("\n").filter((l) => /^(RESULT|SUMMARY)/.test(l))) console.log(`r${round} ${line}`);
      if (out!.exitCode !== 0) failures.push(`${scheme} depth=${depth} rcvbuf=${rcvbuf} delay=${delay}: exit ${out!.exitCode} ${out!.stdout.slice(-2000)} ${out!.stderr.slice(-2000)}`);
    }
  }
  console.log(`origin served ${served} bodies`);
  assert.deepEqual(failures, [], "every body arrived byte-for-byte");
});

// environment_variable vault credentials (lib/egress-secrets.ts): the sandbox holds placeholders; the egress gateway
// puts the secret in their place only on HTTPS requests to the credential's allowed hosts. The gateway's own fetches
// are observed here (Miniflare's outbound service), so the test sees exactly what would leave camelRun.
test("vault environment variables: placeholders in the sandbox, secrets only to allowed hosts at egress", {
  skip: image ? false : "set CAMELFS_TEST_CONTAINER_IMAGE to a local Dockerfile.cf-container image",
  timeout: 300_000,
}, async (t) => {
  const SECRET_A = "real-A-7f1c9e2b44d0", SECRET_A2 = "real-A-rotated-0c3d55", SECRET_B = "real-B-a91f003e72";
  const PH = { veraA: "camelrun_ph_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", veraB: "camelrun_ph_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", hugoA: "camelrun_ph_FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF" };
  const seen: Array<{ url: string; authorization: string | null; body: string }> = [];
  const call = await startRuntime(t, ["vera", "hugo", "gina"], "camelfs-real-vault-env-test", async (req) => {
    const url = new URL(req.url);
    if (url.hostname === "example.com" || url.hostname === "example.org") {
      seen.push({ url: req.url, authorization: req.headers.get("authorization"), body: req.method === "GET" ? "" : await req.text() });
      // Never echoes what it received: the sandbox must not get the secret back from the test either.
      return new MfResponse("observed\n", { status: 200 });
    }
    return mfFetch(req);
  });
  const last = (path: string) => seen.filter((s) => new URL(s.url).pathname === path).at(-1);
  for (const lineage of ["vera", "hugo", "gina"]) {
    await call(lineage, "seed");
    // gina's credential also allows example.org, which gina's network blocks.
    await call(lineage, "cred", { id: "vcrd_a", name: "A_KEY", secret: SECRET_A, hosts: lineage === "gina" ? ["example.com", "example.org"] : ["example.com"] });
  }
  await call("vera", "cred", { id: "vcrd_b", name: "B_KEY", secret: SECRET_B, hosts: ["example.com"], header: true, body: true });
  const code = (args: string) => `curl --silent --show-error --max-time 20 --output /dev/null --write-out '%{http_code}' ${args}`;
  type R = { exitCode: number; stdout: string; stderr: string };

  // vera: unrestricted networking, routed through the gateway for its vault variables.
  const [envOut, printA, allowed, other, form, pyAllowed] = await call<R[]>("vera", "shell", {
    commands: [
      "env; cat /proc/self/environ | tr '\\0' '\\n'",
      "printf %s \"$A_KEY\"",
      code(`-H "Authorization: Bearer $A_KEY" https://example.com/allowed`),
      code(`-H "Authorization: Bearer $A_KEY" https://example.org/other`),
      code(`--data "token=$B_KEY&a=$A_KEY" https://example.com/form`),
      `timeout 20 python3 -c "import os,urllib.request;r=urllib.request.Request('https://example.com/py',headers={'Authorization':'Bearer '+os.environ['A_KEY']});print(urllib.request.urlopen(r,timeout=15).status)"`,
    ],
  });
  for (const r of [envOut, printA]) {
    for (const secret of [SECRET_A, SECRET_B]) assert.ok(!r!.stdout.includes(secret) && !r!.stderr.includes(secret), "no secret in the sandbox's environment");
  }
  assert.match(envOut!.stdout, new RegExp(`^A_KEY=${PH.veraA}$`, "m"));
  assert.match(envOut!.stdout, new RegExp(`^B_KEY=${PH.veraB}$`, "m"));
  assert.equal(printA!.stdout, PH.veraA, "echo $A_KEY shows the placeholder");
  assert.equal(allowed!.stdout, "200", allowed!.stderr);
  assert.equal(last("/allowed")?.authorization, `Bearer ${SECRET_A}`, "an allowed host receives the real secret");
  assert.equal(other!.stdout, "200", other!.stderr);
  assert.equal(last("/other")?.authorization, `Bearer ${PH.veraA}`, "another host receives only the placeholder");
  assert.equal(form!.stdout, "200", form!.stderr);
  assert.equal(last("/form")?.body, `token=${SECRET_B}&a=${PH.veraA}`, "body substitution only for the credential that enables it");
  assert.equal(pyAllowed!.stdout.trim(), "200", `Python reaches the gateway through the interception CA: ${pyAllowed!.stderr}`);
  assert.equal(last("/py")?.authorization, `Bearer ${SECRET_A}`);

  // Rotation: the next request carries the new secret, with no new VM.
  await call("vera", "cred", { id: "vcrd_a", name: "A_KEY", secret: SECRET_A2, hosts: ["example.com"] });
  const [rotated] = await call<R[]>("vera", "shell", { commands: [code(`-H "Authorization: Bearer $A_KEY" https://example.com/rotated`)] });
  assert.equal(rotated!.stdout, "200", rotated!.stderr);
  assert.equal(last("/rotated")?.authorization, `Bearer ${SECRET_A2}`);

  // Archived: the request is not sent; the sandbox gets a 502 naming the variable.
  await call("vera", "cred", { id: "vcrd_a", name: "A_KEY", archived: true, hosts: ["example.com"] });
  const [archived, archivedBody] = await call<R[]>("vera", "shell", {
    commands: [
      code(`-H "Authorization: Bearer $A_KEY" https://example.com/archived`),
      `curl --silent --max-time 20 -H "Authorization: Bearer $A_KEY" https://example.com/archived2`,
    ],
  });
  assert.equal(archived!.stdout, "502");
  assert.match(archivedBody!.stdout, /\$A_KEY.*archived.*not sent/s);
  assert.equal(last("/archived"), undefined, "nothing left camelRun");
  assert.equal(last("/archived2"), undefined);

  // hugo: limited networking (example.com, example.org) with a vault variable. Plain HTTP is never substituted.
  const [fAllowed, fOther, fHttp, fBlocked] = await call<R[]>("hugo", "shell", {
    commands: [
      code(`-H "Authorization: Bearer $A_KEY" https://example.com/f-allowed`),
      code(`-H "Authorization: Bearer $A_KEY" https://example.org/f-other`),
      code(`-H "Authorization: Bearer $A_KEY" http://example.com/f-http`),
      code(`-H "Authorization: Bearer $A_KEY" https://example.net/`),
    ],
  });
  assert.equal(fAllowed!.stdout, "200", fAllowed!.stderr);
  assert.equal(last("/f-allowed")?.authorization, `Bearer ${SECRET_A}`);
  assert.equal(fOther!.stdout, "200");
  assert.equal(last("/f-other")?.authorization, `Bearer ${PH.hugoA}`);
  assert.equal(fHttp!.stdout, "200");
  assert.equal(last("/f-http")?.authorization, `Bearer ${PH.hugoA}`, "plain HTTP keeps the placeholder");
  assert.equal(fBlocked!.stdout, "403", "the network policy still applies");

  // gina: a denylist (example.org blocked). A credential that allows the blocked host does not unblock it: the gateway
  // refuses it before any substitution, and nothing leaves. Other hosts still get the secret.
  const [gBlocked, gBlockedBody, gOpen] = await call<R[]>("gina", "shell", {
    commands: [
      code(`-H "Authorization: Bearer $A_KEY" https://example.org/g-blocked`),
      `curl --silent --max-time 20 -H "Authorization: Bearer $A_KEY" https://example.org/g-blocked2`,
      code(`-H "Authorization: Bearer $A_KEY" https://example.com/g-open`),
    ],
  });
  assert.equal(gBlocked!.stdout, "403", "a blocked host stays blocked when a credential allows it");
  assert.match(gBlockedBody!.stdout, /blocked hosts \(example\.org\)/);
  assert.equal(last("/g-blocked"), undefined, "nothing reached the blocked host");
  assert.equal(last("/g-blocked2"), undefined);
  assert.equal(gOpen!.stdout, "200", gOpen!.stderr);
  assert.equal(last("/g-open")?.authorization, `Bearer ${SECRET_A}`);

  // Nothing the sandbox kept holds a secret: its environment, home and temporary files.
  const [files] = await call<R[]>("vera", "shell", { commands: ["env > \"$HOME/env.txt\"; cat \"$HOME\"/* /tmp/* 2>/dev/null; true"] });
  for (const secret of [SECRET_A, SECRET_A2, SECRET_B]) assert.ok(!files!.stdout.includes(secret), "no secret in the sandbox's files");
});
