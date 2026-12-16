#!/usr/bin/env node
// Offline contract check for sprite-test and sprite-ci. The temporary fly executable points back here.
// Use only a tiny fixture repository and a clean environment, even for --dirty. Never execute a submitted job.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = import.meta.dirname;
const read = (path) => readFileSync(path, "utf8");
const source = read(join(here, "sprite-test"));
const remote = source.split("REMOTE <<'EOF' || true\n")[1].split("\nEOF\n")[0];
const reader = source.match(/^REMOTE_READER='(.*)'$/m)[1];
const header = Buffer.from(remote + "\0");
const { FAKE_DIR: dir, FAKE_CASE: scenario } = process.env;

function payload(stdin) {
  const bytes = Buffer.from(stdin, "base64");
  assert.ok(bytes.subarray(0, header.length).equals(header), "expected the complete NUL-terminated remote script");
  return bytes.subarray(header.length);
}

function fakeFly(argv) {
  const stdin = argv.includes("--stdin") || argv.includes("--ssh") ? readFileSync(0).toString("base64") : "";
  appendFileSync(join(dir, "log"), JSON.stringify({ argv, stdin }) + "\n");
  const fail = (message) => { console.error(message); process.exit(1); };
  const expect = (...args) => assert.deepEqual(argv, ["sprites", ...args]);
  const org = process.env.EXPECT_ORG;
  const name = argv[5];
  const target = ["-o", org, "-s", name];
  const created = join(dir, "created");

  // Fly applies the limits to the command after --, including the executable.
  if (argv[1] === "exec") {
    const command = argv.slice(argv.indexOf("--") + 1);
    if (command.length > 128) fail("argv_too_long");
    if (command.some((arg) => Buffer.byteLength(arg) > 8192)) fail("invalid_argv");
    if (scenario === "limits") return assert.equal(command[0], "true");
  }

  // Manual flyctl examples in sprite-ci.md. No checkpoint, restore or SSH step in the pool itself.
  if (org === "example-org") {
    const scratch = ["-o", org, "-s", "scratch"];
    switch (argv[1]) {
      case "list": expect("list", "-o", org); return console.log("scratch");
      case "exec": expect("exec", ...scratch, "--no-stdin", "-e", "CI=true", "--", "printenv", "CI"); return console.log("true");
      case "restore": expect("restore", ...scratch, "--yes", "v2"); return console.log("Restored v2");
      case "proxy": expect("proxy", "-o", org, "-s", "%h", "--ssh"); return process.stdout.write("SSH-2.0-OpenSSH_9.6\r\n");
      case "checkpoint":
        if (argv[2] === "list") { expect("checkpoint", "list", ...scratch); return console.log("v2  2026-12-16T12:00:00Z  before-upgrade"); }
        if (argv[2] === "create") { expect("checkpoint", "create", ...scratch, "--comment", "before-upgrade"); return console.log("Created v3"); }
        expect("checkpoint", "delete", ...scratch, "--yes", "v1"); return console.log("Deleted v1");
    }
  }

  switch (argv[1]) {
    case "list": {
      expect("list", "-o", org, "--json");
      if (scenario === "offline") fail("no access token");
      const sprites = JSON.parse(process.env.FAKE_POOL);
      if (existsSync(created)) sprites.push({ name: read(created), status: "running" });
      return console.log(JSON.stringify({ sprites }));
    }
    case "create":
      expect("create", "-o", org, "--skip-console", argv[5]);
      if (scenario === "limited") fail("429 rate_limited");
      writeFileSync(created, argv[5]);
      if (scenario === "race") fail("already_exists");
      return console.log("Created " + argv[5]);
    case "destroy":
      expect("destroy", "-o", org, "--yes", argv[5]);
      if (scenario === "destroy-error") fail("operation_timeout");
      return console.log("Destroyed " + argv[5]);
    case "file": {
      const path = argv.at(-1);
      const id = read(join(dir, "id"));
      expect("file", "pull", "-o", org, "-s", "rt-pool-3", "/tmp/pool/runs/" + id + ".pull.tgz", join(dir, "out", id, ".pull.tgz"));
      if (scenario === "pull-error") fail("not_found");
      writeFileSync(join(dir, "report.txt"), "artifact");
      return execFileSync("tar", ["-czf", path, "-C", dir, "report.txt"], { stdio: "inherit" });
    }
    case "exec": {
      const [op, ...args] = argv.slice(12);
      expect("exec", ...target, "--stdin", "--", "bash", "-c", reader, "remote", op, ...args);
      assert.match(name, /^rt-pool-\d+$/);
      const body = payload(stdin);
      if (op === "start") {
        const newline = body.indexOf(10);
        assert.ok(newline > 8192);
        assert.equal(body.readUInt16BE(newline + 1), 0x1f8b, "missing gzip archive after job line");
      } else assert.equal(body.length, 0, op + " forwarded caller stdin");
      const lease = join(dir, "lease");
      const id = join(dir, "id");
      switch (op) {
        case "info":
          assert.deepEqual(args, ["300"]);
          if (name === "rt-pool-5") fail("storage_busy");
          return console.log(name === "rt-pool-3" ? "worker 25 running 10 v2@abc-node22" : "- - free 10");
        case "claim":
          assert.match(args[0], /^[a-f0-9]{16}$/);
          assert.match(args[1], /^.+@.+\/\d+$/);
          assert.deepEqual(args.slice(2), ["300"]);
          if (scenario === "busy") return console.log("held worker 20s running");
          if (scenario === "unreachable" && name === "rt-pool-3") fail("sprite_start_failed");
          writeFileSync(lease, args[0]);
          return console.log("claimed ");
        case "renew":
          assert.deepEqual(args, [read(lease)]);
          if (scenario === "abort") writeFileSync("gate.abort", "");
          return;
        case "unlock": return assert.deepEqual(args, [read(lease)]);
        case "start":
          assert.deepEqual(args, [read(lease), args[1]]);
          assert.match(args[1], /^\d{8}-\d{6}-[a-f0-9]{6}(-r[12])?$/);
          if (scenario === "refused") fail("the lease is another user's, not this run's");
          if (scenario === "upload-error") fail("exec_stream_lost");
          if (scenario === "retry" && !existsSync(id)) { writeFileSync(id, args[1]); fail("exec_stream_lost"); }
          if (scenario !== "retry") writeFileSync(id, args[1]);
          return console.log("started " + read(id));
        case "poll":
          assert.deepEqual(args, [read(id), args[1], "25"]);
          if (scenario === "disconnect") fail("exec_stream_lost");
          if (scenario === "lost") return console.log("lost");
          if (scenario === "retry" && args[1] === "0") return console.log("-\nfirst");
          return console.log(process.env.JOB_EXIT + "\nlast");
        case "stop": return assert.deepEqual(args, [read(id)]);
      }
    }
  }
  assert.fail("unexpected fly invocation");
}

function check(root) {
  const repo = join(root, "repo"), bin = join(root, "bin"), home = join(root, "home");
  const fly = join(root, "fake fly");
  for (const d of [bin, join(home, ".fly/bin"), join(repo, "v2/tests"), join(repo, "v2/camelfsd"), join(repo, "scripts/ci")]) {
    mkdirSync(d, { recursive: true });
  }
  for (const path of [fly, join(bin, "fly"), join(home, ".fly/bin/fly")]) symlinkSync(import.meta.filename, path);
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(bin, "sprite"), '#!/bin/sh\ntouch "$FAKE_DIR/legacy"\nexit 99\n', { mode: 0o755 });
  // Shorten retry delays without leaving the renewer's sleep running for a minute.
  writeFileSync(join(bin, "sleep"), '#!/bin/sh\ncase "$1" in 60) exec /bin/sleep 2;; *) exec /bin/sleep .05;; esac\n', { mode: 0o755 });
  const env = { PATH: bin + ":/usr/bin:/bin", HOME: home, FLY_BIN: fly, SPRITE_SKIP: "rt-pool-2", SPRITE_WAIT_MINUTES: "0" };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, stdio: "inherit" });
  git("init", "-q", "-b", "fixture");
  copyFileSync(join(here, "ci/plan-shards"), join(repo, "scripts/ci/plan-shards"));
  for (const path of ["scripts/ci/v2-durations.tsv", "package-lock.json", "v2/tests/one.test.ts", "v2/camelfsd/main.go"]) writeFileSync(join(repo, path), "");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo, "untracked"), "working tree");

  let count = 0;
  const run = (args, { pool = ["3:running"], status = 0, scenario = "", job = 0, vars = {}, script = "sprite-test", input = "", cwd = repo } = {}) => {
    const dir = mkdtempSync(join(root, "case-"));
    const sprites = pool.map((entry) => {
      const [number, state] = entry.split(":");
      return { name: "rt-pool-" + number, status: state };
    });
    const log = join(dir, "log");
    writeFileSync(log, "");
    writeFileSync(join(dir, "stdin"), input);
    const fds = ["stdin", "stdout", "stderr"].map((file) => openSync(join(dir, file), file === "stdin" ? "r" : "w"));
    const result = spawnSync(script === fly ? fly : join(here, script), args, {
      cwd, stdio: fds, timeout: 10000,
      env: { ...env, FAKE_DIR: dir, FAKE_CASE: scenario, FAKE_POOL: JSON.stringify(sprites), JOB_EXIT: String(job),
        EXPECT_ORG: script === fly ? "example-org" : vars.SPRITE_ORG || "camelai", SPRITE_TEST_OUT: join(dir, "out"), ...vars },
    });
    fds.forEach(closeSync);
    const out = read(join(dir, "stdout")), err = read(join(dir, "stderr"));
    assert.ok(!existsSync(join(dir, "legacy")), "invoked legacy CLI");
    if (existsSync(join(dir, "error"))) assert.fail(read(join(dir, "error")));
    assert.ifError(result.error);
    assert.equal(result.status, status, args[0] + ": " + err + out);
    const calls = read(log).split("\n").filter(Boolean).map(JSON.parse);
    // Check the log independently, including failed attempts and best-effort cleanup that ignores fly's status.
    for (const { argv } of calls) {
      if (argv[1] !== "exec" || scenario === "limits") continue;
      assert.ok(argv.length <= 128, "too many fly exec arguments");
      assert.ok(argv.every((arg) => Buffer.byteLength(arg) <= 8192), "oversized fly exec argument");
    }
    const ops = calls.map(({ argv }) => argv[1] === "exec" ? argv[12] : argv[1]);
    count++;
    return { out, err, calls, ops, dir };
  };
  const probe = (args, status) => run(["sprites", "exec", "--", "true", ...args], { script: fly, scenario: "limits", status });
  const maxBytes = "é".repeat(4096);
  probe([maxBytes, ...Array(126).fill("x")], 0);
  assert.equal(probe([maxBytes + "x"], 1).err, "invalid_argv\n");
  assert.equal(probe(Array(128).fill("x"), 1).err, "argv_too_long\n");
  console.log("ok - fake fly accepts 8192 bytes and 128 arguments, rejects 8193 bytes or 129 arguments");

  const command = ["--", "true"];
  for (const bad of [["--env", "invalid"], ["--sprite", "other"], ["--dir", "/tmp"], ["--pull", "../file"], ["--unknown"]]) {
    assert.deepEqual(run([...bad, ...command], { status: 2 }).ops, []);
  }
  assert.deepEqual(run(command, { vars: { FLY_BIN: join(root, "absent") }, status: 2 }).ops, []);
  const pool = ["10:cold", "2:running", "1:warm", "3:running", "4:suspended", "6", "other"];
  assert.equal(run(["--list"], { pool, vars: { FLY_BIN: "" } }).out, "rt-pool-1\nrt-pool-2\nrt-pool-3\nrt-pool-4\nrt-pool-6\nrt-pool-10\n");
  const minimal = join(root, "minimal");
  mkdirSync(minimal);
  for (const cmd of ["bash", "mkdir", "node"]) symlinkSync(cmd === "node" ? process.execPath : "/bin/" + cmd, join(minimal, cmd));
  assert.deepEqual(run(["--list"], { vars: { FLY_BIN: "", PATH: minimal } }).ops, ["list"]);
  const stats = run(["--stats"], { pool, vars: { SPRITE_ORG: "fixture" } });
  assert.deepEqual(stats.ops, ["list", "info"]);
  assert.match(stats.out, /rt-pool-1\s+warm\s+\(unknown\)/);
  assert.match(stats.out, /rt-pool-4\s+suspended\s+\(unknown\)/);
  assert.match(stats.out, /rt-pool-6\s+unknown/);
  assert.match(stats.out, /1 awake, 1 leased/);
  assert.match(run(["--stats"], { scenario: "offline", status: 2 }).err, /fly auth login/);
  console.log("ok - usage, binary lookup, pool filtering, statuses and auth failure");

  writeFileSync(join(root, "extra"), "added file");
  const options = ["--org", "other", "--dirty", "--dir", "v2", "--add", "../extra:v2", "--no-deps", "--root", "--docker", "--env", "X=a b", "--env", "Y=c=d",
    "--setup", "echo setup", "--pull", "report.txt", "--", "echo", "hello world"];
  const retry = run(options, { pool, scenario: "retry", job: 42, status: 42, vars: { EXPECT_ORG: "other" }, input: "caller input" });
  assert.deepEqual(retry.ops, ["list", "claim", "start", "start", "poll", "poll", "file"]);
  assert.equal(retry.out, "first\nlast\n");
  const [, claim, first, second, , poll] = retry.calls;
  assert.equal(claim.argv[5], "rt-pool-3");
  assert.equal(second.argv[14], first.argv[14] + "-r1");
  assert.equal(poll.argv[14], "6");
  assert.equal(read(join(retry.dir, "out", first.argv[14], "report.txt")), "artifact");
  const stream = payload(first.stdin), nl = stream.indexOf(10);
  assert.ok(nl > 8192);
  const job = Buffer.from(stream.toString("ascii", 0, nl), "base64").toString();
  assert.match(job, /dir=v2 .*root=1 docker=1 deps=0/);
  assert.ok(job.includes("setup=echo\\ setup"));
  for (const kv of ["X=a b", "Y=c=d"]) assert.ok(job.includes(Buffer.from(kv).toString("base64")));
  const local = { cwd: retry.dir, env, stdio: "inherit" };
  writeFileSync(join(retry.dir, "job"), job);
  writeFileSync(join(retry.dir, "tree.tgz"), stream.subarray(nl + 1));
  execFileSync("bash", ["-n", "job"], local);
  execFileSync("tar", ["-tzf", "tree.tgz", "untracked", "v2/extra"], { ...local, stdio: "ignore" });
  console.log("ok - stdin archive, job settings, exec argument limits, start retry, polling offsets, artifact and exit status");

  // Load only function definitions. Stub the package install, privileged commands and Docker itself.
  const docker = source.split("DOCKER <<'EOF' || true\n")[1].split("\nEOF\n")[0];
  assert.ok(job.includes(docker));
  assert.doesNotMatch(docker, /services (create|start|stop|get) docker|pkill -x dockerd/);
  execFileSync("bash", ["-c", docker + `
    docker_install() { :; }
    sudo() {
      case $1 in
        mkdir) return 0 ;;
        tee) cat > socket.conf ;;
        systemctl) echo "$*" >> units; [ "$2" != start ] || ready=1 ;;
        *) exit 1 ;;
      esac
    }
    sleep() { :; }
    timeout() { shift 3; "$@"; }
    docker() { [ "$ready" = 1 ]; }
    docker_root=$PWD/data
    ready=1
    docker_setup || exit 1
    grep -qx "SocketGroup=$(id -gn)" socket.conf || exit 1
    ready=0
    docker_ready
  `], local);
  assert.deepEqual(read(join(retry.dir, "units")).trim().split("\n"), [
    "systemctl daemon-reload", "systemctl restart docker.socket docker.service", "systemctl restart docker", "systemctl start docker",
  ]);
  console.log("ok - Docker socket group, systemd reload, missing data-root restart and start retry");

  const grown = run(["--grow", "1"], { pool: [] });
  assert.deepEqual(grown.ops, ["list", "create", "list", "claim", "start", "poll"]);
  assert.equal(grown.calls[1].argv[5], "rt-pool-1");
  assert.equal(run(command, { pool: [] }).calls[1].argv[5], "rt-pool-1");
  const pin = ["--sprite", "rt-pool-9", ...command];
  assert.deepEqual(run(pin, { scenario: "race" }).ops, ["list", "create", "list", "claim", "start", "poll"]);
  assert.deepEqual(run(pin, { scenario: "limited", status: 2 }).ops, ["list", "create", "list"]);
  const reap = { pool: ["1:cold", "2:running", "3:running", "5:running"] };
  assert.ok(!run(["--reap", "all", "--dry-run"], reap).ops.includes("destroy"));
  assert.deepEqual(run(["--reap", "all"], reap).calls.filter(({ argv }) => argv[1] === "destroy").map(({ argv }) => argv[5]), ["rt-pool-1"]);
  assert.match(run(["--reap", "all"], { ...reap, scenario: "destroy-error" }).err, /destroyed 0 sprite/);
  console.log("ok - grow and warm, auto-grow, pinned create race, rate limit, dry run, lease exclusions and destroy");

  assert.deepEqual(run(command, { scenario: "busy", status: 75, vars: { SPRITE_POOL: "0" } }).ops, ["list"]);
  assert.deepEqual(run(["--sprite", "rt-pool-3", ...command], { scenario: "busy", status: 75 }).ops, ["list", "claim", "list"]);
  assert.deepEqual(run(command, { scenario: "refused", status: 69 }).ops, ["list", "claim", "start", "unlock"]);
  assert.deepEqual(run(command, { scenario: "upload-error", status: 69 }).ops, ["list", "claim", "start", "start", "start", "unlock"]);
  assert.deepEqual(run(command, { scenario: "disconnect", status: 69, vars: { SPRITE_LOST_MINUTES: "0" } }).ops, ["list", "claim", "start", "poll", "stop"]);
  assert.match(run(command, { scenario: "lost", status: 69 }).err, /vanished/);
  assert.match(run(["--pull", "report.txt", ...command], { scenario: "pull-error" }).err, /could not pull/);
  const aborted = run(["--gate", join(repo, "gate"), ...command], { scenario: "abort", status: 75 });
  assert.deepEqual(aborted.ops, ["list", "claim", "renew", "unlock"]);
  assert.equal(read(join(repo, "gate.leased")), "rt-pool-3\n");
  assert.deepEqual(run(command, { scenario: "unreachable", pool: ["3:running", "4:cold"] }).ops, ["list", "claim", "list", "claim", "start", "poll"]);
  const ci = run(["--only", "typecheck", "--shards", "1"], {
    script: "sprite-ci", job: 9, status: 1, pool: ["4:running"], cwd: join(repo, "v2"), vars: { FLY_BIN: "../../fake fly" },
  });
  assert.deepEqual(ci.ops, ["list", "claim", "start", "poll"]);
  assert.match(ci.out, /typecheck\s+FAIL\(9\).*rt-pool-4/);
  console.log("ok - busy, lost and rejected jobs, cleanup, failed pull, candidate fallback and sprite-ci gate");

  const examples = read(join(here, "../docs/operations/sprite-ci.md")).match(/^fly sprites .* -o example-org.*$/gm);
  assert.equal(examples.length, 7);
  assert.equal(new Set(examples).size, 7);
  for (const line of examples) {
    const { calls, out } = run(line.split(" ").slice(1), { script: fly, input: "SSH-2.0-test\r\n" });
    assert.ok(out.length);
    if (line.endsWith("--ssh")) assert.equal(Buffer.from(calls[0].stdin, "base64").toString(), "SSH-2.0-test\r\n");
  }
  console.log("ok - manual plain list, exec -e, checkpoint list/create/delete, restore and proxy --ssh examples");
  console.log("sprite-test-fly-args-check: all " + count + " offline cases passed");
}

if (dir) {
  try { fakeFly(process.argv.slice(2)); }
  catch (error) { appendFileSync(join(dir, "error"), error.stack); process.exitCode = 1; }
} else {
  const root = mkdtempSync(join(tmpdir(), "sprite-test-fly-"));
  try { check(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
