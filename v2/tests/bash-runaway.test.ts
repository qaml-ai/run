import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { detectDegenerateToolCall, repeatedBashCommand, RunawayOutputGuard } from "../worker/src/pi/runaway-guard.ts";

// Pi sends raw JSON fragments. Count the whole delta that first trips the guard.
function firstTrip(raw: string, sizes = [10, 73, 200, 31, 115]) {
  const guard = new RunawayOutputGuard();
  for (let offset = 0, i = 0; offset < raw.length; i++) {
    const delta = raw.slice(offset, offset + sizes[i % sizes.length]);
    offset += delta.length;
    const trip = guard.observe({
      type: "toolcall_delta", contentIndex: 0, delta,
      partial: { content: [{ type: "toolCall", name: "bash" }] } as never,
    });
    if (trip) return { chars: offset, trip };
  }
  return null;
}

for (const run of ["run_98cfbc4b0803150c", "run_ab397c64bf80ea1b", "run_c5fb51d7577fd54a", "run_c4f780c078a8de57"]) {
  test(`bash runaway ${run} stops early and is blocked even without deltas`, t => {
    const read = (suffix: string) => readFileSync(new URL(`./fixtures/runaway/${run}.${suffix}`, import.meta.url), "utf8");
    const raw = read("arguments.json");
    const command = read("command.txt");
    const args = JSON.parse(raw);
    assert.equal(args.command, command);

    // Cover both aligned probes and uneven deltas that split the JSON prefix.
    for (const hit of [firstTrip(raw, [128]), firstTrip(raw)]) {
      assert.ok(hit);
      t.diagnostic(`${run} stopped at ${hit.chars}/${raw.length} characters (period ${hit.trip.repetition?.period})`);
      assert.ok(hit.chars <= 16_384);
      assert.equal(hit.trip.kind, "repetition_loop");
      assert.equal(hit.trip.channel, "toolcall");
    }
    assert.ok(repeatedBashCommand(command));
    assert.ok(detectDegenerateToolCall("bash", args));
  });
}

const heredoc = (body: string) => "cat > out <<'EOF'\n" + body + "EOF\n";
const sections = (section: (i: number) => string) => Array.from({ length: 100 }, (_, i) => section(i)).join("");
for (const [name, command] of Object.entries({
  script: Array.from({ length: 2000 }, (_, i) => `head -25 shots-${i}.py 2>/dev/null | head -1;\n`).join(""),
  generated: heredoc(sections(i => `section ${i}\n` + "sample data\n".repeat(50))),
  css: heredoc(sections(i => `@layer theme${i} {\n` + ".item { color: red; }\n".repeat(20) + "}\n")),
  js: heredoc(sections(i => `items.push(${i});\n` + "items.push(null);\n".repeat(20))),
  rows: heredoc("0,0,0,0,0,0\n".repeat(4000)),
  base64: `echo '${Buffer.alloc(60_000).toString("base64")}' | base64 -d > image.png`,
  imports: heredoc(Array.from({ length: 2000 }, (_, i) => `import { item${i} } from './item${i}.js';\n`).join("")),
  flags: "grep -e foo -e bar -e baz -e qux -- *.ts",
})) {
  test(`bash allows ${name} during streaming and at completion`, () => {
    assert.equal(repeatedBashCommand(command), null);
    assert.equal(detectDegenerateToolCall("bash", { command }), null);
    assert.equal(firstTrip(JSON.stringify({ command })), null);
  });
}

// Only the completed-call paths strip closed heredocs. The stream still treats
// uninterrupted runs of identical non-tabular lines as repeated commands.
test("completed bash calls allow entire heredocs of identical lines", () => {
  for (const line of ["sample data", ".item { color: red; }", "items.push(null);"]) {
    const command = heredoc((line + "\n").repeat(5000));
    assert.equal(repeatedBashCommand(command), null);
    assert.equal(detectDegenerateToolCall("bash", { command }), null);
  }
});
