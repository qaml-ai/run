import assert from "node:assert/strict";
import test from "node:test";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import type { JsonSchema } from "@earendil-works/pi-schema";

function validate(name: string, key: string, schema: JsonSchema, value: ToolCall["arguments"][string]) {
  const parameters = { type: "object", properties: { [key]: schema }, required: [key] };
  return validateToolArguments({ name, description: "", parameters },
    { type: "toolCall", id: "call", name, arguments: { [key]: value } });
}

function fails(schema: JsonSchema, value: ToolCall["arguments"][string], expected: string, key = "m", name = "tool") {
  assert.throws(() => validate(name, key, schema, value), (error: Error) => {
    assert.equal(error.message.split("\n\n")[0], `Validation failed for tool "${name}":\n  - ${expected}`);
    return true;
  });
}

const literals = (...values: string[]) => ({ anyOf: values.map(value => ({ type: "string", const: value })) });

test("camel__browser_action lists the TypeBox method literals", () => {
  const methods = ["goto", "click", "fill", "press", "hover", "selectOption", "check", "uncheck",
    "focus", "type", "evaluate", "screenshot", "waitForSelector", "waitForTimeout", "close"];
  fails(literals(...methods), "navigate", `method: expected one of ${JSON.stringify(methods)}`, "method", "camel__browser_action");
});

test("bot__preview lists channels", () => {
  fails(literals("try", "general"), "123456789012345678", 'channel: expected one of ["try","general"]', "channel", "bot__preview");
});

test("bot__preview lists users", () => {
  fails(literals("alex", "sam", "pip"), "john", 'as: expected one of ["alex","sam","pip"]', "as", "bot__preview");
});

test("plain enum, nested oneOf, refs, singleton enums and nullable literals", () => {
  fails({ enum: ["a", "b"] }, "c", 'm: expected one of ["a","b"]');
  fails({ oneOf: [{ const: "a" }, { enum: ["b"] }] }, "c", 'm: expected one of ["a","b"]');
  fails({ anyOf: [literals("a", "b"), { type: "null" }] }, "c", 'm: expected one of ["a","b",null]');
  fails({ $defs: { choices: { oneOf: [{ const: false }, { enum: [2] }] } },
    anyOf: [{ $ref: "#/properties/m/$defs/choices" }, { const: "a" }] }, "c", 'm: expected one of [false,2,"a"]');
});

test("mixed unions describe alternatives and preserve coercion", () => {
  const schema = { anyOf: [{ const: "auto" }, { type: "integer" }] };
  fails(schema, "x", 'm: expected one of ["auto"] or integer');
  fails({ anyOf: [{ type: "integer" }, literals("auto", "none")] }, "x", 'm: expected one of ["auto","none"] or integer');
  fails({ anyOf: [literals("auto"), { type: "object", required: ["id"] }] }, {}, "m.id: missing");
  assert.deepEqual(validate("tool", "m", schema, "42"), { m: 42 });
  assert.deepEqual(validate("tool", "m", schema, "auto"), { m: "auto" });
  fails({ anyOf: [literals("a", "b"), { type: "string", pattern: "^x" }, { type: "array", items: { type: "integer" } }] },
    "z", 'm: expected one of ["a","b"] or string matching ^x or array');
});

test("long lists use the enum limit", () => {
  const values = Array.from({ length: 24 }, (_, i) => String(i));
  fails(literals(...values), "x", `m: expected one of [${values.slice(0, 20).map(x => JSON.stringify(x)).join(",")}, ... and 4 more]`);
});

test("tag selection, object branch selection and oneOf overlap stay intact", () => {
  const tagged = { anyOf: ["a", "b"].map(kind => ({ type: "object", properties: {
    kind: { const: kind }, size: { type: "integer" },
  }, required: ["kind", "size"] })) };
  fails(tagged, { kind: "c" }, 'm.kind: expected one of ["a","b"]');
  fails(tagged, { kind: "b", size: "bad" }, "m.size: expected integer, got string");
  fails({ anyOf: [{ type: "object", required: ["longerField"] },
    { type: "object", properties: { x: { type: "integer" } } }] }, { x: "bad" }, "m.x: expected integer, got string");
  const overlap = { oneOf: [{ const: "a" }, { type: "string" }] };
  fails(overlap, "a", "m: matches more than one alternative");
  fails({ anyOf: [overlap, { type: "null" }] }, "a", "m: matches more than one alternative");
});
