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
const body = (name) => source.split(name + " <<'EOF' || true\n")[1].split("\nEOF\n")[0];
const reader = source.match(/^REMOTE_READER='(.*)'$/m)[1];
const golden = "rt-golden", label = "camelrun-ci-golden-v1";
const forkPattern = /^rt-job-[0-9a-f]{24}$/;
const tagPattern = /^camelrun-ci-v1 [0-9a-f]{40} [0-9a-f]{24}$/;
const fixtureFork = "rt-job-" + "a".repeat(24);
const { FAKE_DIR: dir, FAKE_CASE: scenario } = process.env;

function payload(stdin, refresh = false) {
  const script = refresh ? ["DOCKER", "DEPS", "REFRESH"].map(body).join("\n") : body("REMOTE");
  const header = Buffer.from(script + "\0");
  const bytes = Buffer.from(stdin, "base64");
  assert.ok(bytes.subarray(0, header.length).equals(header), "expected the complete NUL-terminated remote script");
  return bytes.subarray(header.length);
}

function fakeFly(argv) {
  const stdin = argv.includes("--stdin") || argv.includes("--ssh") ? readFileSync(0).toString("base64") : "";
  const time = Number(read(join(dir, "clock")));
  appendFileSync(join(dir, "log"), JSON.stringify({ argv, stdin, time }) + "\n");
  const fail = (message) => { console.error(message); process.exit(1); };
  const expect = (...args) => assert.deepEqual(argv, ["sprites", ...args]);
  const org = process.env.EXPECT_ORG;
  const name = argv[5];
  const target = ["-o", org, "-s", name];

  // Fly applies the limits to the command after --, including the executable.
  if (argv[1] === "exec") {
    const command = argv.slice(argv.indexOf("--") + 1);
    if (command.length > 128) fail("argv_too_long");
    if (command.some((arg) => Buffer.byteLength(arg) > 8192)) fail("invalid_argv");
    if (scenario === "limits") return assert.equal(command[0], "true");
  }

  // Manual flyctl examples in sprite-ci.md use a disposable scratch sprite.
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

  const created = join(dir, "created"), published = join(dir, "published");
  const sprite = (name) => ({ name, id: "id-" + name, labels: [label], status: "running" });
  const goldenArgs = ["-o", org, "-s", golden];
  const json = (value) => console.log(JSON.stringify(value));
  switch (argv[1]) {
    case "list": {
      expect("list", "-o", org, "--json");
      if (scenario === "offline") fail("no access token");
      const sprites = [{ name: "rt-pool-1" }, { name: "other" }];
      if (!["missing", "create-race"].includes(scenario) || existsSync(created)) {
        sprites.push(scenario === "foreign" ? { name: golden, id: "someone-else" } : sprite(golden));
      }
      if (scenario === "stats") {
        sprites.push({ ...sprite(fixtureFork), status: "cold" }, { ...sprite(fixtureFork.replaceAll("a", "b")), status: undefined });
      }
      return json({ sprites });
    }
    case "create":
      expect("create", "-o", org, "--skip-console", "--label", label, golden, "--json");
      assert.equal(existsSync(created), false);
      writeFileSync(created, "");
      if (scenario === "create-race") fail("already_exists");
      return json(sprite(golden));
    case "checkpoint": {
      if (argv[2] === "create") {
        const comment = argv[8];
        expect("checkpoint", "create", ...goldenArgs, "--comment", comment, "--json");
        assert.match(comment, tagPattern);
        writeFileSync(published, comment);
        return json({ sprite: golden, checkpoint: "v8" });
      }
      expect("checkpoint", "list", ...goldenArgs, "--json");
      if (scenario === "empty-response") return;
      const tag = "camelrun-ci-v1 " + "1".repeat(40) + " " + "2".repeat(24);
      const checkpoints = [{ id: "Current", comment: tag }, { id: "v9", comment: "manual" }];
      if (existsSync(published)) checkpoints.push({ id: "v8", comment: read(published) });
      if (scenario !== "unpublished") checkpoints.push({ id: "v7", comment: tag }, { id: "v6", comment: tag });
      return json(checkpoints);
    }
    case "fork": {
      const fork = argv[9];
      expect("fork", ...goldenArgs, "--checkpoint", "v7", "--name", fork, "--json");
      assert.match(fork, forkPattern);
      if (scenario === "collision") fail("already_exists");
      if (scenario === "limited") fail("429 rate_limited");
      if (scenario === "backoff") {
        const attempts = join(dir, "attempts");
        appendFileSync(attempts, "x");
        const error = ["429\nRetry-After: 13", "Try again in 11s.", "429 rate_limited"][read(attempts).length - 1];
        if (error) fail(error);
      }
      writeFileSync(join(dir, fork), "", { flag: "wx" });
      if (scenario === "fork-interrupt") process.kill(-Number(process.env.CLIENT_PID), "SIGINT");
      if (scenario === "wrong-name") return json({ source: golden, checkpoint: "v7", sprite_name: fixtureFork });
      return json({ source: golden, checkpoint: "v7", sprite_name: fork, sprite: scenario.startsWith("lookup") ? undefined : sprite(fork) });
    }
    case "info": {
      expect("info", ...target, "--json");
      if (name !== golden) {
        assert.match(name, forkPattern);
        assert.ok(existsSync(join(dir, name)));
      }
      if (scenario === "lookup-foreign") return json({ ...sprite(name), labels: [] });
      return json(scenario === "replaced" || existsSync(join(dir, "replaced")) ? { ...sprite(name), id: "replacement" } : sprite(name));
    }
    case "destroy":
      expect("destroy", "-o", org, "--yes", name);
      assert.match(name, forkPattern);
      assert.ok(existsSync(join(dir, name)));
      if (scenario === "destroy-error") fail("operation_timeout");
      if (scenario === "destroy-race") {
        writeFileSync(join(dir, "replaced"), "");
        fail("429 Retry-After: 7");
      }
      rmSync(join(dir, name));
      return console.log("Destroyed " + name);
    case "file": {
      const fork = argv[6], path = argv.at(-1);
      assert.match(fork, forkPattern);
      const id = read(join(dir, fork));
      const ci = process.env.FAKE_CI === "1";
      const file = ci ? "bin/camelfsd" : "report.txt";
      expect("file", "pull", "-o", org, "-s", fork, "/tmp/pool/runs/" + id + ".pull.tgz", ci ? path : join(dir, "out", id, ".pull.tgz"));
      if (ci) assert.ok(path.endsWith("/pull/" + id + "/.pull.tgz"));
      if (scenario === "pull-error") fail("not_found");
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, file), "artifact");
      return execFileSync("tar", ["-czf", path, "-C", dir, file], { stdio: "inherit" });
    }
    case "exec": {
      const [op, ...args] = argv.slice(12);
      expect("exec", ...target, "--stdin", "--", "bash", "-c", reader, "remote", op, ...args);
      const data = payload(stdin, op === "refresh");
      if (op === "refresh") {
        assert.equal(name, golden);
        assert.deepEqual(args, ["3"]);
        assert.equal(data.readUInt16BE(), 0x1f8b);
        if (scenario === "provision-error") fail("npm ci failed");
        return;
      }
      assert.match(name, forkPattern);
      const id = join(dir, name);
      if (op === "start") {
        const newline = data.indexOf(10);
        assert.ok(newline > 8192);
        assert.equal(data.readUInt16BE(newline + 1), 0x1f8b, "missing gzip archive after job line");
        assert.equal(args.length, 1);
        assert.match(args[0], /^\d{8}-\d{6}-[a-f0-9]{6}$/);
        if (scenario === "upload-error") fail("exec_stream_lost");
        if (!read(id)) {
          writeFileSync(id, args[0]);
          if (scenario === "retry") fail("exec_stream_lost");
          if (scenario === "capacity") fail("10 of 10 concurrent sprites are in use. Try again in 11s.");
        }
        assert.equal(args[0], read(id));
        return console.log("started " + read(id));
      }
      assert.equal(data.length, 0, op + " forwarded caller stdin");
      if (op === "stop") return assert.deepEqual(args, [read(id)]);
      if (op === "poll") {
        assert.deepEqual(args, [read(id), args[1], args[2] === "3" && scenario === "signal" ? "3" : "25"]);
        if (scenario === "signal" && args[2] === "25") {
          process.kill(Number(process.env.CLIENT_PID), "SIGTERM");
          // The long poll is still in progress while the CI parent signals its client.
          execFileSync("/bin/sleep", [".2"], { stdio: "inherit" });
          return console.log("-");
        }
        if (scenario === "destroy-error") {
          // A concurrent reaper must skip this still-running client, even if cleanup will later fail.
          execFileSync(join(here, "sprite-test"), ["--reap"], { stdio: "inherit", timeout: 2000 });
        }
        if (scenario === "disconnect") fail("exec_stream_lost");
        if (scenario === "lost") return console.log("lost");
        if (scenario === "retry" && args[1] === "0") return console.log("-\nfirst");
        return console.log(process.env.JOB_EXIT + "\nlast");
      }
    }
  }
  assert.fail("unexpected fly invocation");
}

function check(root) {
  const repo = join(root, "repo"), bin = join(root, "bin"), fly = join(root, "fake fly");
  for (const d of [bin, join(repo, "v2/tests"), join(repo, "v2/camelfsd"), join(repo, "scripts/ci")]) mkdirSync(d, { recursive: true });
  for (const path of [fly, join(bin, "fly")]) symlinkSync(import.meta.filename, path);
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(bin, "sprite"), '#!/bin/sh\ntouch "$FAKE_DIR/legacy"\nexit 99\n', { mode: 0o755 });
  // Advance virtual time when waiting for Fly, leaving sprite-ci's progress ticks out of the clock.
  writeFileSync(join(bin, "date"), '#!/bin/sh\nif [ "$1" = +%s ]; then cat "$FAKE_DIR/clock"; else exec /bin/date "$@"; fi\n', { mode: 0o755 });
  writeFileSync(join(bin, "sleep"), `#!/bin/sh
    if [ "$FAKE_CI" = 1 ] && [ "$PPID" = "$CLIENT_PID" ]; then exec /bin/sleep .05; fi
    cd "$FAKE_DIR" || exit
    echo $(( $(cat clock) + $1 )) > "clock.$$" && mv "clock.$$" clock
  `, { mode: 0o755 });
  const env = { PATH: bin + ":/usr/bin:/bin", HOME: root, FLY_BIN: fly };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, stdio: "inherit" });
  git("init", "-q", "-b", "fixture");
  copyFileSync(join(here, "ci/plan-shards"), join(repo, "scripts/ci/plan-shards"));
  for (const path of ["scripts/ci/v2-durations.tsv", "package-lock.json", "v2/tests/one.test.ts", "v2/camelfsd/main.go"]) writeFileSync(join(repo, path), "");
  const secretFiles = [".env", "v2/.env.test", "v2/.dev.vars", "private.pem", "tls.key", "id_rsa", "keys.tfvars", "credentials.json", "secrets"];
  for (const path of secretFiles) writeFileSync(join(repo, path), "excluded fixture");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo, "untracked"), "working tree");
  writeFileSync(join(repo, ".dev.vars.local"), "excluded fixture");

  let count = 0;
  const run = (args, { dir = mkdtempSync(join(root, "case-")), status = 0, scenario = "", job = 0, vars = {}, script = "sprite-test", input = "", cwd = repo } = {}) => {
    const home = join(dir, "home");
    if (!existsSync(home)) {
      mkdirSync(join(home, ".fly/bin"), { recursive: true });
      symlinkSync(import.meta.filename, join(home, ".fly/bin/fly"));
      writeFileSync(join(dir, "clock"), "1800000000\n");
    }
    const log = join(dir, "log");
    writeFileSync(log, "");
    writeFileSync(join(dir, "stdin"), input);
    const fds = ["stdin", "stdout", "stderr"].map((file) => openSync(join(dir, file), file === "stdin" ? "r" : "w"));
    const target = script === fly ? fly : join(here, script);
    const result = spawnSync("bash", ["-c", 'export CLIENT_PID=$$; exec "$@"', "fixture", target, ...args], {
      cwd, stdio: fds, timeout: 10000, detached: scenario === "fork-interrupt",
      env: { ...env, HOME: home, FAKE_DIR: dir, FAKE_CASE: scenario, FAKE_CI: script === "sprite-ci" ? "1" : "0", JOB_EXIT: String(job),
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
  for (const bad of [["--env", "invalid"], ["--sprite", "rt-pool-1"], ["--gate", "g"], ["--dir", "/tmp"],
    ["--pull", "../file"], ["--add", "private.pem:v2"], ["--unknown"]]) {
    assert.deepEqual(run([...bad, ...command], { status: 2 }).ops, []);
  }
  for (const args of [["--grow", "1"], ["--reap", "all"], ["--refresh-golden", "--dirty"], ["--refresh-golden", ...command]]) {
    assert.deepEqual(run(args, { status: 2 }).ops, []);
  }
  assert.deepEqual(run(command, { vars: { FLY_BIN: join(root, "absent") }, status: 2 }).ops, []);
  const listed = run(["--list"], { scenario: "stats", vars: { FLY_BIN: "" } });
  assert.deepEqual(listed.out.trim().split("\n").sort(), [golden, fixtureFork, fixtureFork.replaceAll("a", "b")]);
  const minimal = join(root, "minimal");
  mkdirSync(minimal);
  for (const cmd of ["bash", "mkdir", "mktemp", "node", "date", "jq", "perl", "rm", "flock", "cat", "sort", "grep"]) {
    symlinkSync(cmd === "node" ? process.execPath : "/bin/" + cmd, join(minimal, cmd));
  }
  assert.deepEqual(run(["--list"], { vars: { FLY_BIN: "", PATH: minimal } }).ops, ["list"]);
  const stats = run(["--stats"], { scenario: "stats", vars: { SPRITE_ORG: "fixture" } });
  assert.deepEqual(stats.ops, ["list", "checkpoint"]);
  for (const item of [golden, "v7", fixtureFork, "cold", "unknown"]) assert.ok(stats.out.includes(item), stats.out);
  assert.doesNotMatch(stats.out, /rt-pool/);
  assert.match(run(["--stats"], { scenario: "offline", status: 2 }).err, /fly auth login/);
  console.log("ok - usage, binary lookup, golden and live fork filtering, statuses and auth failure");

  function tree(bytes) {
    const path = mkdtempSync(join(root, "tree-"));
    writeFileSync(join(path, "tree.tgz"), bytes);
    execFileSync("tar", ["-xzf", "tree.tgz"], { cwd: path, env, stdio: "inherit" });
    for (const file of [...secretFiles, ".dev.vars.local"]) assert.ok(!existsSync(join(path, file)), file);
    assert.ok(existsSync(join(path, "package-lock.json")));
    return path;
  }
  const refresh = ["--refresh-golden", "--ref", "HEAD"];
  assert.deepEqual(run(command, { scenario: "missing", status: 2 }).ops, ["list"]);
  assert.deepEqual(run(command, { scenario: "unpublished", status: 2 }).ops, ["list", "checkpoint"]);
  assert.deepEqual(run(command, { scenario: "empty-response", status: 2 }).ops, ["list", "checkpoint"]);
  for (const args of [command, refresh]) assert.deepEqual(run(args, { scenario: "foreign", status: 2 }).ops, ["list"]);
  const initial = run(refresh, { scenario: "missing" });
  assert.deepEqual(initial.ops, ["list", "create", "info", "refresh", "checkpoint", "checkpoint"]);
  assert.equal(initial.calls[4].argv[2], "create");
  assert.equal(initial.calls[5].argv[2], "list");
  const goldenTree = tree(payload(initial.calls[3].stdin, true));
  assert.ok(!existsSync(join(goldenTree, "untracked")));
  writeFileSync(join(initial.dir, "refresh"), ["DOCKER", "DEPS", "REFRESH"].map(body).join("\n"));
  execFileSync("bash", ["-n", "refresh"], { cwd: initial.dir, env, stdio: "inherit" });
  assert.match(body("REFRESH"), /docker_setup/);
  assert.match(body("REFRESH"), /dependencies/);
  const update = run(refresh);
  assert.deepEqual(update.ops, ["list", "info", "refresh", "checkpoint", "checkpoint"]);
  assert.notEqual(initial.calls[4].argv[8], update.calls[3].argv[8]);
  assert.deepEqual(run(refresh, { scenario: "provision-error", status: 1 }).ops, ["list", "info", "refresh"]);
  assert.deepEqual(run(refresh, { scenario: "create-race", status: 1 }).ops, ["list", "create"]);
  console.log("ok - golden ownership, create, secret-filtered refresh, checkpoint publication and provisioning failure");

  const acquire = ["list", "checkpoint", "fork"], cleanup = ["info", "destroy"];
  const normal = [...acquire, "start", "poll", ...cleanup];
  writeFileSync(join(root, "extra"), "added file");
  const options = ["--org", "other", "--dirty", "--dir", "v2", "--add", "../extra:v2", "--no-deps", "--root", "--docker", "--env", "X=a b", "--env", "Y=c=d",
    "--setup", "echo setup", "--pull", "report.txt", "--", "echo", "hello world"];
  const retry = run(options, { scenario: "retry", job: 42, status: 42, vars: { EXPECT_ORG: "other" }, input: "caller input" });
  assert.deepEqual(retry.ops, [...acquire, "start", "start", "poll", "poll", "file", ...cleanup]);
  assert.equal(retry.out, "first\nlast\n");
  const [, , fork, first, second, , poll] = retry.calls;
  assert.equal(fork.argv[9], first.argv[5]);
  assert.deepEqual(second.argv, first.argv);
  assert.equal(second.stdin, first.stdin);
  assert.equal(poll.argv[14], "6");
  assert.equal(read(join(retry.dir, "out", first.argv[13], "report.txt")), "artifact");
  const stream = payload(first.stdin), nl = stream.indexOf(10);
  assert.ok(nl > 8192);
  const job = Buffer.from(stream.toString("ascii", 0, nl), "base64").toString();
  assert.match(job, /dir=v2 .*root=1 docker=1 deps=0/);
  assert.ok(job.includes("setup=echo\\ setup"));
  for (const kv of ["X=a b", "Y=c=d"]) assert.ok(job.includes(Buffer.from(kv).toString("base64")));
  const local = { cwd: retry.dir, env, stdio: "inherit" };
  writeFileSync(join(retry.dir, "job"), job);
  execFileSync("bash", ["-n", "job"], local);
  const dirty = tree(stream.subarray(nl + 1));
  assert.equal(read(join(dirty, "untracked")), "working tree");
  assert.equal(read(join(dirty, "v2/extra")), "added file");
  console.log("ok - stdin archive, secret exclusions, settings, start retry, polling offsets, artifact and exit status");

  // Load only function definitions. Stub the package install, privileged commands and Docker itself.
  const docker = body("DOCKER");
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

  assert.deepEqual(run(command, { scenario: "collision", status: 1 }).ops, acquire);
  assert.deepEqual(run(command, { scenario: "wrong-name", status: 2 }).ops, acquire);
  assert.deepEqual(run(command, { scenario: "fork-interrupt", status: 130 }).ops, [...acquire, ...cleanup]);
  assert.deepEqual(run(command, { scenario: "lookup" }).ops, [...acquire, "info", "start", "poll", ...cleanup]);
  assert.deepEqual(run(command, { scenario: "lookup-foreign", status: 2 }).ops, [...acquire, "info"]);
  assert.deepEqual(run(command, { scenario: "upload-error", status: 69 }).ops, [...acquire, "start", "start", "start", ...cleanup]);
  const lost = run(command, { scenario: "disconnect", status: 69, vars: { SPRITE_LOST_MINUTES: "0" } });
  assert.deepEqual(lost.ops, [...acquire, "start", "poll", "stop", ...cleanup]);
  assert.match(run(command, { scenario: "lost", status: 69 }).err, /vanished/);
  assert.match(run(["--pull", "report.txt", ...command], { scenario: "pull-error" }).err, /could not pull/);
  const signal = run(command, { scenario: "signal", status: 130 });
  assert.deepEqual(signal.ops, [...acquire, "start", "poll", "stop", "poll", ...cleanup]);
  console.log("ok - failed fork, identity lookup, upload retries, lost job, failed pull and signal cleanup");

  const kept = run(["--keep", "--quiet", ...command], { job: 12, status: 12 });
  assert.deepEqual(kept.ops, [...acquire, "start", "poll"]);
  assert.ok(kept.err.includes(kept.calls[2].argv[9]));
  assert.deepEqual(run(["--reap"], { dir: kept.dir }).ops, []);
  const orphan = run(["--quiet", ...command], { scenario: "destroy-error", job: 12, status: 12 });
  assert.deepEqual(orphan.ops, normal);
  const name = orphan.calls[2].argv[9];
  assert.ok(orphan.err.includes(name));
  assert.deepEqual(run(["--reap"], { dir: orphan.dir, vars: { SPRITE_ORG: "other" } }).ops, []);
  assert.deepEqual(run(["--reap"], { dir: orphan.dir, scenario: "replaced", status: 1 }).ops, ["info"]);
  const dry = run(["--reap", "--dry-run"], { dir: orphan.dir });
  assert.deepEqual(dry.ops, ["info"]);
  assert.ok((dry.out + dry.err).includes(name));
  const reaped = run(["--reap"], { dir: orphan.dir });
  assert.deepEqual(reaped.ops, cleanup);
  assert.equal(reaped.calls[1].argv[5], name);
  assert.deepEqual(run(["--reap"], { dir: orphan.dir }).ops, []);
  const replaced = run(command, { scenario: "destroy-race" });
  assert.deepEqual(replaced.ops, [...normal, "info"]);
  assert.match(replaced.err, /identity changed/);
  console.log("ok - kept forks, failed cleanup, org and ID checks, dry run and local orphan reaping");

  assert.deepEqual(run(command, { scenario: "limited", vars: { SPRITE_WAIT_MINUTES: "0" }, status: 75 }).ops, acquire);
  const backoff = run(command, { scenario: "backoff" });
  const attempts = backoff.calls.filter(({ argv }) => argv[1] === "fork");
  assert.equal(attempts.length, 4);
  for (const [i, min] of [13, 11, 8].entries()) {
    assert.ok(attempts[i + 1].time >= attempts[i].time + min);
    assert.deepEqual(attempts[i + 1].argv, attempts[i].argv);
  }
  assert.deepEqual(backoff.ops.slice(-2), cleanup);
  const capacity = run(command, { scenario: "capacity" });
  assert.deepEqual(capacity.ops, [...acquire, "start", "start", "poll", ...cleanup]);
  assert.ok(capacity.calls[4].time >= capacity.calls[3].time + 11);
  console.log("ok - 429 timeout, Retry-After, flyctl retry hints, pacing and exec capacity retries");

  const ci = run(["--only", "typecheck", "--shards", "1"], {
    script: "sprite-ci", job: 9, status: 1, cwd: join(repo, "v2"), vars: { FLY_BIN: "../../fake fly" },
  });
  assert.deepEqual(ci.ops, normal);
  assert.match(ci.out, /typecheck\s+FAIL\(9\).*rt-job-[0-9a-f]{24}/);
  const selected = ["--only", "typecheck", "--shards", "1"];
  const timeout = run(selected, { script: "sprite-ci", scenario: "limited", vars: { SPRITE_WAIT_MINUTES: "0" }, status: 75 });
  assert.deepEqual(timeout.ops, acquire);
  assert.deepEqual(run(selected, { script: "sprite-ci", job: 75, status: 1 }).ops, normal);
  const interrupted = run(selected, { script: "sprite-ci", scenario: "signal", status: 130 });
  assert.deepEqual(interrupted.ops, [...acquire, "start", "poll", "stop", "poll", ...cleanup]);
  const inspect = run([...selected, "--dirty", "--keep"], { script: "sprite-ci", job: 7, status: 1 });
  assert.deepEqual(inspect.ops, [...acquire, "start", "poll"]);
  const working = payload(inspect.calls[3].stdin);
  assert.equal(read(join(tree(working.subarray(working.indexOf(10) + 1)), "untracked")), "working tree");
  const shards = ["--only", "v2-test-1", "--shards", "1"];
  const broken = run(shards, { script: "sprite-ci", scenario: "pull-error", status: 1 });
  assert.deepEqual(broken.ops, [...acquire, "start", "poll", "file", ...cleanup]);
  assert.match(broken.out, /camelfsd\s+FAIL/);
  assert.match(broken.out, /v2-test-1\s+NOT RUN/);
  const parallel = run(["--only", "typecheck,v2-test-1", "--shards", "1"], { script: "sprite-ci" });
  const forks = parallel.calls.filter(({ argv }) => argv[1] === "fork").map(({ argv }) => argv[9]);
  const destroyed = parallel.calls.filter(({ argv }) => argv[1] === "destroy").map(({ argv }) => argv[5]);
  assert.equal(new Set(forks).size, 3);
  assert.deepEqual(destroyed.sort(), forks.sort());
  assert.ok(Number(read(join(parallel.dir, "clock"))) >= 1800000012);
  const starts = parallel.calls.filter(({ argv }) => argv[12] === "start");
  assert.equal(starts.length, 3);
  const shard = starts.find(({ stdin }) => {
    const data = payload(stdin);
    return Buffer.from(data.subarray(0, data.indexOf(10)).toString(), "base64").toString().includes("v2/tests/one.test.ts");
  });
  assert.ok(parallel.calls.indexOf(shard) > parallel.ops.indexOf("file"));
  const data = payload(shard.stdin);
  assert.equal(read(join(tree(data.subarray(data.indexOf(10) + 1)), "v2/camelfsd/bin/camelfsd")), "artifact");
  assert.deepEqual(run(shards, { script: "sprite-ci", dir: parallel.dir }).ops, normal);
  console.log("ok - CI failure summary, unique paced forks, camelfsd pull, shard input, cached reuse and failed build dependency");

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
