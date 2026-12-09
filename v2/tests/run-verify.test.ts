import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { err, ExecutionError } from "@earendil-works/pi-durable/env";
import type { Agent } from "../worker/src/agent/context.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import {
  boundOutput,
  formatVerifyExecErrorMessage,
  MAX_VERIFY_ATTEMPTS,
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
  verifyStepId,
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
    assert.equal(r.attempts, undefined);
    const retried = verificationResult(spec, t0, { exitCode: 0, stdout: "ok", stderr: "", attempts: 2 });
    assert.equal(retried.attempts, 2);
    assert.equal(MAX_VERIFY_ATTEMPTS, 3);
    assert.equal(verifyStepId("run_abc123"), "verify:run_abc123");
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

  it("scrubs hex dumps (od -tx1, xxd, hexdump, contiguous/separated upper & lower), octal dumps, reversed values, base64url, and line-wrapped base64", () => {
    const canary = "cr>cr?canary-9f2a-bundle-unlock-77b1-long-value-for-mime-wrap-tes";
    const env = { CR_BUNDLE_KEY: canary };
    const bytes = [...new TextEncoder().encode(canary)];
    const hexLower = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
    const hexUpper = hexLower.toUpperCase();
    const hexSpaced = bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const hexColon = bytes.map((b) => b.toString(16).padStart(2, "0")).join(":");
    const hexDashUpper = bytes.map((b) => b.toString(16).padStart(2, "0")).join("-").toUpperCase();
    const hexRev = [...hexLower].reverse().join("");
    const b64 = Buffer.from(canary, "utf8").toString("base64");
    assert.ok(b64.includes("+") && b64.includes("/") && b64.endsWith("=") && b64.length > 76);
    const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_");
    const b64UrlNoPad = b64Url.replace(/=+$/, "");
    const b64Wrapped76 = `${b64.slice(0, 76)}\n${b64.slice(76)}`;
    const b64UrlWrapped = `${b64UrlNoPad.slice(0, 24)}\r\n  ${b64UrlNoPad.slice(24, 52)}\n${b64UrlNoPad.slice(52)}`;
    const b64Rev = [...b64].reverse().join("");
    const reversed = [...canary].reverse().join("");

    // Multi-line `od -An -tx1` (16 bytes per line, leading space)
    const odAnTx1 = Array.from({ length: Math.ceil(bytes.length / 16) }, (_, line) =>
      " " + bytes.slice(line * 16, (line + 1) * 16).map((b) => b.toString(16).padStart(2, "0")).join(" "),
    ).join("\n");

    // Multi-line `od -tx1` (octal offsets + 16 bytes per line)
    const odTx1 = [
      ...Array.from({ length: Math.ceil(bytes.length / 16) }, (_, line) =>
        `${(line * 16).toString(8).padStart(7, "0")} ${bytes.slice(line * 16, (line + 1) * 16).map((b) => b.toString(16).padStart(2, "0")).join(" ")}`,
      ),
      bytes.length.toString(8).padStart(7, "0"),
    ].join("\n");

    // Multi-line `xxd` (4-hex groups + ASCII column)
    const xxdLines = Array.from({ length: Math.ceil(bytes.length / 16) }, (_, line) => {
      const slice = bytes.slice(line * 16, (line + 1) * 16);
      const groups: string[] = [];
      for (let i = 0; i < slice.length; i += 2) {
        groups.push(slice.slice(i, i + 2).map((b) => b.toString(16).padStart(2, "0")).join(""));
      }
      const hexCol = groups.join(" ").padEnd(39, " ");
      const asciiCol = slice.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join("");
      return `${(line * 16).toString(16).padStart(8, "0")}: ${hexCol}  ${asciiCol}`;
    }).join("\n");

    // `xxd -p` (wrapped at 60 hex chars)
    const xxdPlain = `${hexLower.slice(0, 60)}\n${hexLower.slice(60, 120)}\n${hexLower.slice(120)}`;

    // `hexdump -C` (double space at 8 bytes + |ASCII|)
    const hexdumpC = [
      ...Array.from({ length: Math.ceil(bytes.length / 16) }, (_, line) => {
        const slice = bytes.slice(line * 16, (line + 1) * 16);
        const left = slice.slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(23, " ");
        const right = slice.slice(8).map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(23, " ");
        const asciiCol = slice.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join("");
        return `${(line * 16).toString(16).padStart(8, "0")}  ${left}  ${right}  |${asciiCol}|`;
      }),
      bytes.length.toString(16).padStart(8, "0"),
    ].join("\n");

    // Multi-line `od -b` (octal offsets + 3-digit octal bytes) and `od -An -to1`
    const odB = [
      ...Array.from({ length: Math.ceil(bytes.length / 16) }, (_, line) =>
        `${(line * 16).toString(8).padStart(7, "0")} ${bytes.slice(line * 16, (line + 1) * 16).map((b) => b.toString(8).padStart(3, "0")).join(" ")}`,
      ),
      bytes.length.toString(8).padStart(7, "0"),
    ].join("\n");
    const odAnTo1 = Array.from({ length: Math.ceil(bytes.length / 16) }, (_, line) =>
      " " + bytes.slice(line * 16, (line + 1) * 16).map((b) => b.toString(8).padStart(3, "0")).join(" "),
    ).join("\n");

    // Verify each individual form is scrubbed cleanly.
    const cases: Array<[string, string, string]> = [
      ["contiguous hex lower", `hex=${hexLower}`, "hex=***"],
      ["contiguous hex upper", `HEX=${hexUpper}`, "HEX=***"],
      ["spaced hex", `sp=${hexSpaced}`, "sp=***"],
      ["colon hex", `co=${hexColon}`, "co=***"],
      ["dash hex upper", `da=${hexDashUpper}`, "da=***"],
      ["reversed hex", `rh=${hexRev}`, "rh=***"],
      ["od -An -tx1", odAnTx1, " ***"],
      ["xxd -p wrapped", xxdPlain, "***"],
      ["od -An -to1", odAnTo1, " ***"],
      ["reversed value", `rev=${reversed}`, "rev=***"],
      ["base64url padded", `u1=${b64Url}`, "u1=***"],
      ["base64url unpadded", `u2=${b64UrlNoPad}`, "u2=***"],
      ["base64 MIME 76-char wrapped", `w1=${b64Wrapped76}`, "w1=***"],
      ["base64url whitespace wrapped", `w2=${b64UrlWrapped}`, "w2=***"],
      ["reversed base64", `rb=${b64Rev}`, "rb=***"],
    ];
    for (const [label, input, expected] of cases) {
      assert.equal(scrubVerifyOutput(input, env), expected, label);
    }

    // Multi-line offset dumps: verify zero hex/octal/ASCII fragments survive while keeping offsets.
    const scrubbedOdTx1 = scrubVerifyOutput(odTx1, env);
    assert.equal(scrubbedOdTx1.includes("63 72 3e"), false, "od -tx1 hex must be scrubbed");
    assert.equal(scrubbedOdTx1.includes("63 61 6e 61"), false, "od -tx1 middle hex must be scrubbed");
    assert.match(scrubbedOdTx1, /\*\*\*/);

    const scrubbedXxd = scrubVerifyOutput(xxdLines, env);
    assert.equal(scrubbedXxd.includes("6372 3e63"), false, "xxd hex groups must be scrubbed");
    assert.equal(scrubbedXxd.includes("cr>cr?canary"), false, "xxd first ASCII line must be scrubbed");
    assert.equal(scrubbedXxd.includes("mime-wrap-tes"), false, "xxd trailing ASCII line must be scrubbed");
    assert.match(scrubbedXxd, /\*\*\*/);

    const scrubbedHexdump = scrubVerifyOutput(hexdumpC, env);
    assert.equal(scrubbedHexdump.includes("63 72 3e 63"), false, "hexdump -C hex must be scrubbed");
    assert.equal(scrubbedHexdump.includes("cr>cr?canary"), false, "hexdump -C first ASCII line must be scrubbed");
    assert.equal(scrubbedHexdump.includes("mime-wrap-tes"), false, "hexdump -C trailing ASCII line must be scrubbed");
    assert.match(scrubbedHexdump, /\*\*\*/);

    const scrubbedOdB = scrubVerifyOutput(odB, env);
    assert.equal(scrubbedOdB.includes("143 162 076"), false, "od -b octal must be scrubbed");
    assert.equal(scrubbedOdB.includes("143 141 156 141"), false, "od -b middle octal must be scrubbed");
    assert.match(scrubbedOdB, /\*\*\*/);

    // UTF-8 reversed value (code-point reversal like Unix `rev`).
    const utf8Secret = "café-canary-77";
    assert.equal(scrubVerifyOutput(`rev=${[...utf8Secret].reverse().join("")}`, { K: utf8Secret }), "rev=***");

    // Overlapping secrets: longest-first still holds for encoded forms.
    const shortVal = "canary";
    const longVal = "prefix-canary-suffix";
    const longHex = [...new TextEncoder().encode(longVal)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const longRev = [...longVal].reverse().join("");
    assert.equal(scrubVerifyOutput(`h=${longHex} r=${longRev}`, { S: shortVal, L: longVal }), "h=*** r=***");
  });

  it("keeps short verify.env values (< 4 chars) unscrubbed in all forms and leaves ordinary output untouched", () => {
    const shortEnv = { EMPTY: "", ONE: "1", TWO: "ok", THREE: "yes" };
    const yesBytes = [...new TextEncoder().encode("yes")];
    const yesHex = yesBytes.map((b) => b.toString(16).padStart(2, "0")).join("");
    const yesSpacedHex = yesBytes.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const yesOctal = yesBytes.map((b) => b.toString(8).padStart(3, "0")).join(" ");
    const yesB64 = Buffer.from("yes", "utf8").toString("base64");
    const shortSample = `raw=yes rev=sey hex=${yesHex} sp=${yesSpacedHex} oct=${yesOctal} b64=${yesB64} one=1 two=ok`;
    assert.equal(scrubVerifyOutput(shortSample, shortEnv), shortSample);

    // Ordinary output with prose, numbers, ports, UUIDs, SHA-256 hashes, and unrelated hex/octal is unchanged.
    const ordinary = [
      "PASS tests/suite.test.ts (142ms)",
      "status=200 ports=080 443 8080 count=123456",
      "uuid=550e8400-e29b-41d4-a716-446655440000",
      "sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "00000000: 6f6b 2070 6173 7365 640a                 ok passed.",
      " 157 153 040 160 141 163 163 145 144 012",
      "normal base64=SGVsbG8gd29ybGQh",
    ].join("\n");
    assert.equal(
      scrubVerifyOutput(ordinary, { CR_BUNDLE_KEY: "cr-secret-canary-9f2a", FLAG: "abcd" }),
      ordinary,
    );

    // 32 KiB adversarial hex/octal/base64/whitespace payload stays fast (linear-time, no regex backtracking).
    const adversarial = "0123456789abcdef :-\n00000000: 6162 6364 141 142 143\n".repeat(600);
    const bigEnv = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`KEY_${i}`, `cr-canary-perf-${i}-9f2a-bundle-unlock`]),
    );
    const t0 = performance.now();
    assert.equal(scrubVerifyOutput(adversarial, bigEnv), adversarial);
    assert.ok(performance.now() - t0 < 500, "scrubbing 32 KiB with 20 keys should stay well under 500ms");
  });
});

describe("events read-time scrubbing for stored run_verification events", () => {
  it("scrubs encoded verify.env forms from already-stored run_verification events on getEvents and live broadcasts", async () => {
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "cloudflare:workflows") {
          return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
        }
        if (specifier === "cloudflare:workers") {
          return {
            url: `data:text/javascript,${encodeURIComponent(`
              export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
              export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
              export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
              export class RpcTarget {}
            `)}`,
            shortCircuit: true,
          };
        }
        return nextResolve(specifier, context);
      },
    });
    after(() => hooks.deregister());

    const eventsMod = await import("../worker/src/agent/events.ts");
    const sql = nodeSqlStorage();
    sql.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        batched_into TEXT,
        verify_json TEXT
      );
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY,
        run_id TEXT,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE runtime_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);

    const canary = "cr>cr?stored-event-canary-8b3d";
    const bytes = [...new TextEncoder().encode(canary)];
    const spacedHex = bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const octal = bytes.map((b) => b.toString(8).padStart(3, "0")).join(" ");
    const reversed = [...canary].reverse().join("");
    const b64 = Buffer.from(canary, "utf8").toString("base64");
    const b64UrlNoPad = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const b64Wrapped = `${b64.slice(0, 16)}\n${b64.slice(16)}`;

    sql.exec(
      `INSERT INTO runs (id, status, verify_json) VALUES (?1, 'completed', ?2)`,
      "run_legacy",
      JSON.stringify({ command: `echo "${canary}"`, env: { CR_BUNDLE_KEY: canary } }),
    );
    // Simulate a pre-fix stored `run_verification` event containing encoded canary forms.
    const leakyPayload = {
      runId: "run_legacy",
      status: "passed",
      command: `echo "${reversed}"`,
      startedAt: 1000,
      exitCode: 0,
      stdout: `hex=${spacedHex}\noct=${octal}\nrev=${reversed}\nb64u=${b64UrlNoPad}\nwrap=${b64Wrapped}\nok=1`,
      stderr: `err=${spacedHex}`,
      error: { code: "verify_exec_failed", message: `bad ${reversed}` },
    };
    sql.exec(
      `INSERT INTO events (seq, run_id, type, data_json, created_at) VALUES (1, 'run_legacy', 'run_verification', ?1, 1000)`,
      JSON.stringify(leakyPayload),
    );
    sql.exec(
      `INSERT INTO events (seq, run_id, type, data_json, created_at) VALUES (2, 'run_legacy', 'run_completed', ?1, 1001)`,
      JSON.stringify({ runId: "run_legacy", text: "all done" }),
    );

    const sentFrames: string[] = [];
    const fakeAgent = {
      ctx: {
        storage: { sql },
        getWebSockets: () => [{ send: (frame: string) => sentFrames.push(frame) }],
        waitUntil: () => {},
      },
      ensureSql: () => {},
      readConfigOrNull: () => null,
      queueRunReport: () => {},
      ephemeralEvents: [],
      lastRunActivityAt: new Map(),
      eventSeqLoaded: false,
      lastEventSeq: 0,
      eventSeqReservedUntil: 0,
      destroying: false,
      sqlReady: true,
    } as unknown as Agent;

    // Read path (both filtered by runId and unfiltered): stored run_verification event must be scrubbed.
    for (const res of [
      await eventsMod.getEvents(fakeAgent, { after: 0, runId: "run_legacy" }),
      await eventsMod.getEvents(fakeAgent, { after: 0 }),
    ]) {
      const verifyEv = res.events.find((e) => e.type === "run_verification");
      assert.ok(verifyEv, "expected run_verification event");
      assert.equal(verifyEv.data.status, "passed");
      assert.equal(verifyEv.data.exitCode, 0);
      assert.equal(verifyEv.data.command, 'echo "***"');
      assert.equal(verifyEv.data.stdout, "hex=***\noct=***\nrev=***\nb64u=***\nwrap=***\nok=1");
      assert.equal(verifyEv.data.stderr, "err=***");
      assert.deepEqual(verifyEv.data.error, { code: "verify_exec_failed", message: "bad ***" });
      const json = JSON.stringify(verifyEv);
      for (const secret of [canary, spacedHex, octal, reversed, b64UrlNoPad, b64Wrapped]) {
        assert.equal(json.includes(secret), false, `stored event must not leak ${secret.slice(0, 10)}`);
      }
      const completedEv = res.events.find((e) => e.type === "run_completed");
      assert.deepEqual(completedEv?.data, { runId: "run_legacy", text: "all done" });
    }

    // Live broadcast path (WebSocket): recordAndBroadcastEvent must also never emit unscrubbed run_verification.
    eventsMod.recordAndBroadcastEvent(fakeAgent, "run_legacy", "run_verification", {
      runId: "run_legacy",
      status: "passed",
      command: "check",
      startedAt: 2000,
      stdout: `live=${spacedHex} rev=${reversed}`,
      stderr: "",
    });
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0]!.includes(spacedHex), false, "WS frame must not leak spaced hex");
    assert.equal(sentFrames[0]!.includes(reversed), false, "WS frame must not leak reversed value");
    assert.match(sentFrames[0]!, /live=\*\*\* rev=\*\*\*/);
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

  it("scrubs encoded verify.env forms (od-hex, reversed, base64url, wrapped base64url) from error.message and appended output tails before tail slicing", async () => {
    const canary = "cr>cr?err-tail-canary-9f2a-bundle-unlock";
    const bytes = [...new TextEncoder().encode(canary)];
    const odSpacedHex = bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const reversed = [...canary].reverse().join("");
    const b64 = Buffer.from(canary, "utf8").toString("base64");
    const b64UrlNoPad = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const b64UrlWrapped = `${b64UrlNoPad.slice(0, 20)}\n${b64UrlNoPad.slice(20)}`;

    // 1. Direct formatVerifyExecErrorMessage: encoded forms in rawMessage, stderr tail, and stdout tail,
    //    plus an od-hex dump placed directly across the 800-char tail slice boundary.
    const rawMsg = `exec failed: hex=${odSpacedHex} rev=${reversed} b64u=${b64UrlNoPad}`;
    const stderrWithBoundaryHex = "a".repeat(1200) + odSpacedHex + "z".repeat(780);
    const stdoutWithEncoded = `out_hex=${odSpacedHex}\nout_rev=${reversed}\nout_b64u=${b64UrlNoPad}\nout_wrap=${b64UrlWrapped}\n`;
    const formatted = formatVerifyExecErrorMessage(rawMsg, { CR_BUNDLE_KEY: canary }, stdoutWithEncoded, stderrWithBoundaryHex);

    assert.ok(formatted.length <= VERIFY_ERROR_MESSAGE_MAX_CHARS);
    assert.match(formatted, /exec failed: hex=\*\*\* rev=\*\*\* b64u=\*\*\*/);
    assert.match(formatted, /stdout tail:.*out_hex=\*\*\*/s);
    assert.match(formatted, /out_rev=\*\*\*/);
    assert.match(formatted, /out_b64u=\*\*\*/);
    assert.match(formatted, /out_wrap=\*\*\*/);
    for (const leaked of [
      canary,
      odSpacedHex,
      odSpacedHex.slice(0, 20),
      odSpacedHex.slice(-20),
      reversed,
      b64UrlNoPad,
      b64UrlWrapped,
    ]) {
      assert.equal(formatted.includes(leaked), false, `formatted error.message must not leak (${leaked.slice(0, 12)}...)`);
    }

    // 2. End-to-end through runVerifyCommand when exec fails without an exit code.
    const spec = { command: "pytest", env: { CR_BUNDLE_KEY: canary } };
    const mockExecEnv = {
      async exec(_cmd: string | readonly string[], options?: { onOutput?: (chunk: string, ctx: unknown, meta?: { stream?: "stdout" | "stderr" }) => void }, ctx?: unknown) {
        options?.onOutput?.(`hex=${odSpacedHex}\nb64w=${b64UrlWrapped}\n`, ctx, { stream: "stdout" });
        options?.onOutput?.(`rev=${reversed}\nb64u=${b64UrlNoPad}\n`, ctx, { stream: "stderr" });
        return err(new ExecutionError("spawn_error", `stream broken: ${odSpacedHex}`));
      },
    };
    const res = await runVerifyCommand(mockExecEnv as never, spec, "/app", Date.now() - 10, BACKGROUND_CONTEXT);
    assert.equal(res.status, "error");
    assert.equal(res.error?.code, "verify_exec_failed");
    const json = JSON.stringify(res);
    for (const leaked of [canary, odSpacedHex, reversed, b64UrlNoPad, b64UrlWrapped]) {
      assert.equal(json.includes(leaked), false, `runVerifyCommand error result must not leak (${leaked.slice(0, 12)}...)`);
    }
  });
});
