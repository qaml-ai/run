import assert from "node:assert/strict";
import { it } from "node:test";
import { heredocTimeoutHint } from "../worker/src/pi/bash-heredoc.ts";

for (const line of ["PY > /dev/null", "PY* 2>/dev/null || true", "PY tam", "PY file", "PY called 2>/dev/null || true equal", "PY   "]) {
  it(`identifies extra text in ${JSON.stringify(line)}`, () => {
    const hint = heredocTimeoutHint(`python <<'PY'\nbody\n${line}\necho next`);
    assert.ok(hint.includes("<<'PY'"));
    assert.ok(hint.includes(JSON.stringify(line)));
    assert.match(hint, /terminator "PY" must be alone/);
  });
}

it("removes quotes and escapes from the delimiter only", () => {
  for (const opener of ['<< "PY"', "<<\\PY", "<<P'Y'", "<<-\t'PY'"]) {
    assert.ok(heredocTimeoutHint(`cat ${opener}\nbody\n${opener.startsWith("<<-") ? "\t" : ""}PY bad`).includes('"PY bad"'));
  }
  assert.match(heredocTimeoutHint("cat <<'END HERE'\nEND HERE bad"), /"END HERE bad"/);
  assert.match(heredocTimeoutHint('cat <<"$tag"\n$tag bad'), /"\$tag bad"/);
});

it("reads queued bodies in order, ignoring apparent syntax inside them", () => {
  const script = "cat <<A <<-B # <<C\nA data\ncat <<D\nB\nA\n\tB extra";
  assert.match(heredocTimeoutHint(script), /opened with <<-B/);
  assert.equal(heredocTimeoutHint(script + "\n\tB"), "");
  assert.match(heredocTimeoutHint(script + "\nB\ncat <<C\nC junk"), /opened with <<C/);
});

it("ignores valid closers, cut-off bodies, here strings, comments and quoted text", () => {
  for (const script of [
    "cat <<PY\nPY data\nPY", "cat <<-'PY'\nPY extra\n\tPY\n", "cat <<PY\nbody",
    "cat <<PY\n\tPY bad", "cat <<<PY\nPY bad", "echo '<<PY'\nPY bad",
    'echo "one\n<<PY"\nPY bad', "echo hi # <<PY\nPY bad", "echo \\<\\<PY\nPY bad",
    "cat <<PY\nPY bad\nP\\\nY",
  ]) assert.equal(heredocTimeoutHint(script), "", script);
});
