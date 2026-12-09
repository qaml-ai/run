import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { err, ExecutionError } from "@earendil-works/pi-durable/env";
import {
  boundOutput,
  formatVerifyExecErrorMessage,
  normalizeRunVerify,
  runVerifyCommand,
  scrubRunVerification,
  scrubVerifyOutput,
  shQuote,
  VERIFY_BOOT_GRACE_MS,
  VERIFY_DEADLINE_CAP_MS,
  VERIFY_ERROR_MESSAGE_MAX_CHARS,
  VERIFY_OUTPUT_HEAD_BYTES,
  VERIFY_OUTPUT_TAIL_BYTES,
  VERIFY_SCRUB_MIN_LENGTH,
  verificationResult,
  verifyCwd,
  verifyDeadlineMs,
  verifyScript,
  withDeadline,
} from "../worker/src/lib/run-verify.ts";
import { REDACTED, redactAgentConfigFields, redactRunRecord, redactVerifySpec, restoreVerifySpec, verifyHasRedactedValue } from "../worker/src/lib/redact.ts";
import { ApiError } from "../worker/src/types.ts";

/** A run's `verify` option: validation, the script the sandbox runs, and the recorded result. */

const bad = (raw: unknown, re: RegExp) =>
  assert.throws(() => normalizeRunVerify(raw), (e: Error & { status?: number; code?: string }) => e.status === 400 && e.code === "invalid_verify" && re.test(e.message));

describe("normalizeRunVerify", () => {
  it("takes a command string or an object, and null for none", () => {
    assert.equal(normalizeRunVerify(null), null);
    assert.deepEqual(normalizeRunVerify("bash tests/test.sh"), { command: "bash tests/test.sh" });
    assert.deepEqual(normalizeRunVerify({ command: "pytest", timeoutSeconds: 900, env: { A: "1" }, cwd: "/app" }), { command: "pytest", timeoutSeconds: 900, env: { A: "1" }, cwd: "/app" });
    assert.deepEqual(normalizeRunVerify({ command: "x", env: {} }), { command: "x" });
  });
  it("refuses what it cannot run", () => {
    bad({ command: " " }, /command/);
    bad({ command: "x", timeoutSeconds: 0 }, /1 to 1170/);
    bad({ command: "x", timeoutSeconds: 1171 }, /1 to 1170/);
    bad({ command: "x", timeoutSeconds: 1.5 }, /1 to 1170/);
    bad({ command: "x", env: { PATH: "/x" } }, /env\.PATH/);
    bad({ command: "x", env: { A: 1 } }, /env\.A/);
    bad({ command: "x", cwd: "rel" }, /absolute/);
    bad({ command: "x", files: [] }, /not a verify field/);
    bad(42, /command/);
  });
});

describe("verifyScript", () => {
  it("runs the command in a subshell with its variables and returns the shell to where it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-"));
    const spec = normalizeRunVerify({ command: "echo \"in $(pwd) as $MODE\"; cd /; exit 7", env: { MODE: "it's" } })!;
    // What the daemon's persistent shell runs: its own `cd` into verifyCwd, then the script, then reads $? and $PWD.
    const shell = `cd /tmp\ncd ${JSON.stringify(dir)}\n${verifyScript(spec)}\necho "rc=$? pwd=$PWD mode=\${MODE:-unset}"`;
    const out = execFileSync("bash", ["--noprofile", "--norc", "-c", shell], { encoding: "utf8" });
    assert.equal(out, `in ${dir} as it's\nrc=7 pwd=/tmp mode=unset\n`);
  });
  it("names /workspace so the exec path enters it", () => {
    assert.equal(verifyCwd({ command: "x" }, "/workspace"), "/workspace/.");
    assert.equal(verifyCwd({ command: "x" }, "/app"), "/app");
    assert.equal(verifyCwd({ command: "x", cwd: "/workspace/sub" }, "/app"), "/workspace/sub");
  });
  it("survives persistent shell options (set -euo pipefail) and unset OLDPWD without aborting early", () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-strict-"));
    const spec = normalizeRunVerify({
      // Simulates a grader checking a missing reward file before printing diagnostics and exiting non-zero.
      command: 'cat /nonexistent-verify-file 2>/dev/null; echo "after-missing mode=$MODE"; exit 7',
      env: { MODE: "strict" },
    })!;
    // Simulates an earlier agent command leaving `set -euo pipefail` enabled and OLDPWD unset.
    const shell = `set -euo pipefail\nunset OLDPWD\ncd ${JSON.stringify(dir)}\n${verifyScript(spec)}\necho "SENTINEL rc=$?"`;
    const out = execFileSync("bash", ["--noprofile", "--norc", "-c", shell], { encoding: "utf8" });
    assert.equal(out, "after-missing mode=strict\nSENTINEL rc=7\n");
  });
});

describe("verificationResult", () => {
  it("records status, exit code and bounded output", () => {
    const spec = { command: "t" };
    const t0 = Date.now() - 5;
    assert.equal(verificationResult(spec, t0, { exitCode: 0, stdout: "ok", stderr: "" }).status, "passed");
    const failed = verificationResult(spec, t0, { exitCode: 2, stdout: "", stderr: "boom" });
    assert.equal(failed.status, "failed");
    assert.equal(failed.exitCode, 2);
    assert.ok(failed.durationMs! >= 5);
    const timedOut = verificationResult(spec, t0, { stdout: "partial", stderr: "", timedOut: true });
    assert.equal(timedOut.status, "timed_out");
    assert.equal(timedOut.exitCode, undefined);
    assert.equal(timedOut.stdout, "partial");
    const errored = verificationResult(spec, t0, { stdout: "", stderr: "", error: { code: "insufficient_credits", message: "no" } });
    assert.equal(errored.status, "error");
    assert.equal(errored.error?.code, "insufficient_credits");
    const big = "a".repeat(VERIFY_OUTPUT_HEAD_BYTES) + "MIDDLE".repeat(10_000) + "z".repeat(VERIFY_OUTPUT_TAIL_BYTES);
    const b = boundOutput(big);
    assert.equal(b.truncated, true);
    assert.equal(b.bytes, big.length);
    assert.ok(b.text.startsWith("a".repeat(VERIFY_OUTPUT_HEAD_BYTES)) && b.text.endsWith("z".repeat(VERIFY_OUTPUT_TAIL_BYTES)));
    assert.match(b.text, /output truncated, 60000 bytes omitted/);
    const r = verificationResult(spec, t0, { exitCode: 0, stdout: big, stderr: "" });
    assert.equal(r.stdoutTruncated, true);
    assert.equal(r.stdoutBytes, big.length);
    assert.equal(r.stderrTruncated, undefined);
  });
});

describe("verify deadline", () => {
  it("bounds the step by its timeout, the environment wait and a boot, and gives the run a result past it", async () => {
    assert.equal(verifyDeadlineMs({ command: "x", timeoutSeconds: 10 }, 600_000), 10_000 + 600_000 + VERIFY_BOOT_GRACE_MS);
    assert.equal(verifyDeadlineMs({ command: "x" }, 0), 600_000 + VERIFY_BOOT_GRACE_MS);
    assert.equal(verifyDeadlineMs({ command: "x", timeoutSeconds: 1170 }, 600_000), VERIFY_DEADLINE_CAP_MS);
    assert.ok(VERIFY_DEADLINE_CAP_MS < 25 * 60_000, "below the stalled-run watchdog");
    const never = new Promise<string>(() => {});
    assert.equal(await withDeadline(never, 20, () => "deadline"), "deadline");
    assert.equal(await withDeadline(Promise.resolve("done"), 1_000, () => "deadline"), "done");
    const late = new Promise<string>((_, reject) => setTimeout(() => reject(new Error("late")), 30));
    assert.equal(await withDeadline(late, 5, () => "deadline"), "deadline");
    await new Promise((r) => setTimeout(r, 40)); // the late rejection is not unhandled
  });
});

describe("verify.env redaction and restore", () => {
  it("redacts verify.env values on specs, run records, and agent configs without mutating inputs", () => {
    const spec = { command: "pytest", timeoutSeconds: 60, cwd: "/app", env: { CR_BUNDLE_KEY: "marker-bundle-1", OTHER: "marker-2" } };
    const before = structuredClone(spec);
    assert.deepEqual(redactVerifySpec(spec), {
      command: "pytest",
      timeoutSeconds: 60,
      cwd: "/app",
      env: { CR_BUNDLE_KEY: REDACTED, OTHER: REDACTED },
    });
    assert.deepEqual(spec, before);
    assert.deepEqual(redactVerifySpec({ command: "pytest" }), { command: "pytest" });
    assert.equal(redactVerifySpec("pytest"), "pytest");

    const run = { id: "run_1", verify: spec };
    assert.deepEqual(redactRunRecord(run).verify, {
      command: "pytest",
      timeoutSeconds: 60,
      cwd: "/app",
      env: { CR_BUNDLE_KEY: REDACTED, OTHER: REDACTED },
    });

    const agent = redactAgentConfigFields({ id: "agt_1", verify: spec, lastRun: run });
    assert.deepEqual((agent.verify as typeof spec).env, { CR_BUNDLE_KEY: REDACTED, OTHER: REDACTED });
    assert.deepEqual(((agent.lastRun as typeof run).verify as typeof spec).env, { CR_BUNDLE_KEY: REDACTED, OTHER: REDACTED });
    assert.equal(verifyHasRedactedValue(agent.verify), true);
    assert.equal(verifyHasRedactedValue(spec), false);
  });

  it("restores placeholders from sources in order, rejects unmatched ones, and guards run-level command/cwd", () => {
    const primary = { command: "pytest", cwd: "/app", env: { A: "marker-a1", B: "marker-b1" } };
    const fallback = { command: "pytest", cwd: "/app", env: { B: "marker-b2", C: "marker-c2" } };
    const incoming = { command: "pytest -v", cwd: "/app", env: { A: REDACTED, B: "marker-b-new", C: REDACTED } };

    assert.deepEqual(restoreVerifySpec(incoming, [primary, fallback]), {
      command: "pytest -v",
      cwd: "/app",
      env: { A: "marker-a1", B: "marker-b-new", C: "marker-c2" },
    });
    // Legacy "***" stored in a source never supplies a credential.
    assert.deepEqual(
      restoreVerifySpec({ command: "pytest", env: { A: REDACTED } }, [{ command: "pytest", env: { A: REDACTED } }, primary]),
      { command: "pytest", env: { A: "marker-a1" } },
    );
    assert.throws(
      () => restoreVerifySpec({ command: "pytest", env: { MISSING: REDACTED, ALSO: REDACTED } }, [primary]),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "redacted_value_unmatched" && err.message.includes("(1 more like it)"),
    );

    // Run-level restore requires matching command and cwd.
    assert.deepEqual(
      restoreVerifySpec({ command: "pytest", cwd: "/app", timeoutSeconds: 30, env: { A: REDACTED } }, [primary], { requireSameCommandAndCwd: true }),
      { command: "pytest", cwd: "/app", timeoutSeconds: 30, env: { A: "marker-a1" } },
    );
    assert.throws(
      () => restoreVerifySpec({ command: "echo $A", cwd: "/app", env: { A: REDACTED } }, [primary], { requireSameCommandAndCwd: true }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "redacted_value_unmatched" && /command or cwd/.test(err.message),
    );
    assert.throws(
      () => restoreVerifySpec({ command: "pytest", cwd: "/tmp", env: { A: REDACTED } }, [primary], { requireSameCommandAndCwd: true }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "redacted_value_unmatched" && /command or cwd/.test(err.message),
    );
  });

  it("scrubs exact, multiple, overlapping, and encoded verify.env values while skipping empty/short values", () => {
    assert.equal(VERIFY_SCRUB_MIN_LENGTH, 4);

    // Exact match and multiple occurrences / multiple keys.
    assert.equal(
      scrubVerifyOutput("k1=marker-alpha-1 k2=marker-beta-2 again=marker-alpha-1", {
        K1: "marker-alpha-1",
        K2: "marker-beta-2",
      }),
      "k1=*** k2=*** again=***",
    );

    // Overlapping values: longer values must be replaced before shorter substrings.
    assert.equal(
      scrubVerifyOutput("full=prefix-secret-suffix short=secret", {
        SHORT: "secret",
        LONG: "prefix-secret-suffix",
      }),
      "full=*** short=***",
    );

    // Empty and short values (< 4 chars) are skipped so output is not mangled; length 4 is scrubbed.
    assert.equal(
      scrubVerifyOutput("empty= a=1 b=ok c=yes d=abcd", {
        EMPTY: "",
        ONE: "1",
        TWO: "ok",
        THREE: "yes",
        FOUR: "abcd",
      }),
      "empty= a=1 b=ok c=yes d=***",
    );

    // Encodings: shell-quoted (shQuote & bash set -x), base64 (UTF-8), URL-encoded, JSON-escaped.
    const quoted = "it's-a-secret-marker";
    const special = 'tok+a/b=c&"d\\e\nf';
    const utf8 = "café-secret-marker";
    const env = { QUOTED: quoted, SPECIAL: special, UTF8: utf8 };
    const quotedB64 = Buffer.from(quoted, "utf8").toString("base64");
    const utf8B64 = Buffer.from(utf8, "utf8").toString("base64");
    const specialUrl = encodeURIComponent(special);
    const specialJson = JSON.stringify({ SPECIAL: special });

    const sample = [
      `sh=${shQuote(quoted)}`,
      `+ export 'QUOTED=${quoted.replace(/'/g, "'\\''")}'`,
      `b64=${quotedB64}`,
      `utf8=${utf8} utf8b64=${utf8B64} utf8url=${encodeURIComponent(utf8)}`,
      `url=${specialUrl}`,
      `json=${specialJson}`,
    ].join("\n");
    const scrubbed = scrubVerifyOutput(sample, env);
    assert.equal(
      scrubbed,
      [
        "sh='***'",
        "+ export 'QUOTED=***'",
        "b64=***",
        "utf8=*** utf8b64=*** utf8url=***",
        "url=***",
        'json={"SPECIAL":"***"}',
      ].join("\n"),
    );

    // Unpaired UTF-16 surrogate in an env value does not throw URIError.
    const surrogate = "\uD800marker-surrogate";
    assert.equal(scrubVerifyOutput(`v=${surrogate}`, { S: surrogate }), "v=***");
  });

  it("scrubs stdout, stderr, error.message, and command before boundOutput truncation without changing pass/fail", () => {
    const marker = "cr-boundary-marker-9876543210";
    const spec = {
      command: `test "$KEY" = "${marker}" && echo ok`,
      env: { KEY: marker, SHORT: "1" },
    };
    const t0 = Date.now() - 5;

    // Place marker directly across both the head (8 KiB) and tail (24 KiB) cut boundaries.
    const headPrefix = marker.slice(0, 10);
    const tailSuffix = marker.slice(-10);
    const bigStdout =
      "a".repeat(VERIFY_OUTPUT_HEAD_BYTES - 10) +
      marker +
      "m".repeat(5_000) +
      marker +
      "z".repeat(VERIFY_OUTPUT_TAIL_BYTES - 10);

    const passed = verificationResult(spec, t0, {
      exitCode: 0,
      stdout: bigStdout,
      stderr: `trace: ${marker} short=1`,
    });
    assert.equal(passed.status, "passed");
    assert.equal(passed.exitCode, 0);
    assert.equal(passed.stdoutTruncated, true);
    assert.equal(passed.command, 'test "$KEY" = "***" && echo ok');
    assert.equal(passed.stdout!.includes(marker), false);
    assert.equal(passed.stdout!.includes(headPrefix), false, "head fragment must not survive boundary cut");
    assert.equal(passed.stdout!.includes(tailSuffix), false, "tail fragment must not survive boundary cut");
    assert.equal(passed.stderr, "trace: *** short=1");
    assert.equal(passed.stderrBytes, new TextEncoder().encode("trace: *** short=1").length);

    // Failed outcome and error.message scrubbing preserve status/exitCode.
    const failed = verificationResult(spec, t0, { exitCode: 2, stdout: marker, stderr: marker });
    assert.equal(failed.status, "failed");
    assert.equal(failed.exitCode, 2);
    assert.equal(failed.stdout, "***");
    assert.equal(failed.stderr, "***");

    const errored = verificationResult(spec, t0, {
      stdout: "",
      stderr: "",
      error: { code: "verify_exec_failed", message: `sandbox failed with ${marker}` },
    });
    assert.equal(errored.status, "error");
    assert.equal(errored.error?.message, "sandbox failed with ***");
  });

  it("scrubs command and verification on run reads while keeping agent/definition verify.command lossless", () => {
    const marker = "cr-cmd-marker-44f2";
    const spec = { command: `test "$KEY" = "${marker}"`, env: { KEY: marker } };
    const rawVerification = {
      status: "passed" as const,
      command: spec.command,
      startedAt: 1,
      stdout: `got ${marker}`,
      stderr: `err ${marker}`,
      error: { code: "verify_exec_failed", message: `msg ${marker}` },
    };

    // Default redactVerifySpec (agent / definition configs) preserves command for lossless round-trip writes.
    assert.deepEqual(redactVerifySpec(spec), { command: spec.command, env: { KEY: REDACTED } });

    // Run reads scrub verify.command and verification fields without mutating inputs.
    const run = { id: "run_1", verify: spec, verification: rawVerification };
    const before = structuredClone(run);
    const redactedRun = redactRunRecord(run);
    assert.deepEqual(run, before);
    assert.deepEqual(redactedRun.verify, { command: 'test "$KEY" = "***"', env: { KEY: REDACTED } });
    assert.equal(redactedRun.verification?.command, 'test "$KEY" = "***"');
    assert.equal(redactedRun.verification?.stdout, "got ***");
    assert.equal(redactedRun.verification?.stderr, "err ***");
    assert.equal(redactedRun.verification?.error?.message, "msg ***");

    // Already-clean verification returns the same reference.
    const clean = { status: "passed" as const, command: "pytest", startedAt: 1, stdout: "ok", stderr: "" };
    assert.equal(scrubRunVerification(clean, spec.env), clean);
  });
});

describe("runVerifyCommand early stream EOF and error reporting", () => {
  it("replaces opaque EOF with a descriptive error and bounded scrubbed output tail when no exit code is reported", async () => {
    const marker = "cr-stream-eof-marker-7721";
    const spec = { command: "pytest", env: { CR_BUNDLE_KEY: marker } };
    const noisyPrefix = "x".repeat(2000);
    const mockExecEnv = {
      async exec(_cmd: string | readonly string[], options?: { onOutput?: (chunk: string, ctx: unknown, meta?: { stream?: "stdout" | "stderr" }) => void }, ctx?: unknown) {
        options?.onOutput?.(`${noisyPrefix}\nout-tail secret=${marker}\n`, ctx, { stream: "stdout" });
        options?.onOutput?.(`err-line key=${marker}\nInvalid private path: /tests\n`, ctx, { stream: "stderr" });
        return err(new ExecutionError("spawn_error", "EOF"));
      },
    };

    const res = await runVerifyCommand(mockExecEnv as never, spec, "/app", Date.now() - 10, BACKGROUND_CONTEXT);
    assert.equal(res.status, "error");
    assert.equal(res.error?.code, "verify_exec_failed");
    assert.notEqual(res.error?.message, "EOF");
    assert.match(res.error!.message, /closed unexpectedly \(EOF\)/);
    assert.match(res.error!.message, /stderr tail:.*Invalid private path: \/tests/s);
    assert.match(res.error!.message, /stdout tail:.*out-tail secret=\*\*\*/s);
    assert.ok(res.error!.message.length <= VERIFY_ERROR_MESSAGE_MAX_CHARS);
    assert.equal(JSON.stringify(res).includes(marker), false, "verify.env secret must be scrubbed everywhere");
  });

  it("recovers real exit code and scrubbed bounded output when an early-closing exec stream carries an exitCode", async () => {
    const marker = "cr-stream-exitcode-marker-8832";
    const spec = { command: "pytest", env: { CR_BUNDLE_KEY: marker } };
    const mockExecEnv = {
      async exec(_cmd: string | readonly string[], options?: { onOutput?: (chunk: string, ctx: unknown, meta?: { stream?: "stdout" | "stderr" }) => void }, ctx?: unknown) {
        options?.onOutput?.(`partial stdout ${marker}\n`, ctx, { stream: "stdout" });
        options?.onOutput?.(`killed by OOM ${marker}\n`, ctx, { stream: "stderr" });
        const cause = Object.assign(new Error("EOF"), { exitCode: 137 });
        return err(new ExecutionError("spawn_error", "EOF", cause));
      },
    };

    const res = await runVerifyCommand(mockExecEnv as never, spec, "/app", Date.now() - 10, BACKGROUND_CONTEXT);
    assert.equal(res.status, "failed");
    assert.equal(res.exitCode, 137);
    assert.equal(res.error, undefined);
    assert.equal(res.stdout, "partial stdout ***\n");
    assert.equal(res.stderr, "killed by OOM ***\n");
    assert.equal(JSON.stringify(res).includes(marker), false);
  });

  it("scrubs secrets spanning the error tail boundary before slicing", () => {
    const marker = "cr-tail-boundary-secret-0123456789";
    const padded = "a".repeat(1500) + marker + "z".repeat(790);
    const msg = formatVerifyExecErrorMessage("EOF", { KEY: marker }, "", padded);
    assert.equal(msg.includes(marker), false);
    assert.equal(msg.includes(marker.slice(0, 12)), false);
    assert.equal(msg.includes(marker.slice(-12)), false);
    assert.ok(msg.length <= VERIFY_ERROR_MESSAGE_MAX_CHARS);
  });
});
