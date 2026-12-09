import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { boundOutput, normalizeRunVerify, verifyDeadlineMs, VERIFY_BOOT_GRACE_MS, VERIFY_DEADLINE_CAP_MS, withDeadline, verificationResult, verifyCwd, verifyScript, VERIFY_OUTPUT_HEAD_BYTES, VERIFY_OUTPUT_TAIL_BYTES } from "../worker/src/lib/run-verify.ts";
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
});
