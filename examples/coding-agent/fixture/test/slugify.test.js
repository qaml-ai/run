import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("lowercases and joins words", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("collapses punctuation and repeated spaces into one dash", () => {
  assert.equal(slugify("Hello,   World!"), "hello-world");
});

test("trims leading and trailing separators", () => {
  assert.equal(slugify("  --Ship it--  "), "ship-it");
});
