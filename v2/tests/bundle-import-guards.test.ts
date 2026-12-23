// What a module may import at runtime, so the Durable Objects, workflows and cron handlers that only need a stub, a
// helper or a type do not bundle another object's implementation (measured 2026-12-06: ChannelDO bundled 3.3 MiB and
// VoiceCallDO 3.2 MiB through `getTenantStub`/`getAgentStub` imported from tenant-do.ts/agent-do.ts).
// - tenant-do.ts and agent-do.ts are imported for their values only by the Worker entries that export those classes:
//   index.ts (camelrun-v2-prod: exports all classes for tombstones/rollback) and entry-tenant.ts
//   (camelrun-v2-prod-tenant: exports TenantDO only, never agent-do.ts). Everything else imports stubs from
//   tenant-rpc.ts / agent/shared.ts, helpers and types from tenant/shared.ts, and `import type` the classes.
// - model-ids.ts imports nothing that reaches the model catalog or pi-ai, so TenantDO, auth and the compat facades
//   can name and check models without bundling prices (model-catalog-data.ts) or provider JSON.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const SRC = join(import.meta.dirname, "..", "worker", "src");

function sources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) out.push({ file: relative(SRC, path).split("\\").join("/"), text: readFileSync(path, "utf8") });
    }
  };
  walk(SRC);
  return out;
}

function namedBindingsAreAllTypeOnly(bindings: ts.NamedImports | ts.NamedExports): boolean {
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly);
}

function isRuntimeImportDeclaration(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return true; // side-effect import
  if (clause.isTypeOnly) return false;
  if (clause.name) return true; // default import
  if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) return true;
  if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    return !namedBindingsAreAllTypeOnly(clause.namedBindings);
  }
  return true;
}

function isRuntimeExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (!node.moduleSpecifier) return false;
  if (node.isTypeOnly) return false;
  if (node.exportClause && ts.isNamedExports(node.exportClause) && namedBindingsAreAllTypeOnly(node.exportClause)) {
    return false;
  }
  return true;
}

function specifierOf(node: ts.ImportDeclaration | ts.ExportDeclaration | ts.CallExpression): string | undefined {
  const expr = ts.isCallExpression(node) ? node.arguments[0] : node.moduleSpecifier;
  return expr && ts.isStringLiteralLike(expr) ? expr.text : undefined;
}

/** Specifiers this file imports or re-exports at runtime, including dynamic `import("...")`. */
function runtimeImports(text: string, fileName: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isRuntimeImportDeclaration(node)) {
      const spec = specifierOf(node);
      if (spec) out.push(spec);
    } else if (ts.isExportDeclaration(node) && isRuntimeExportDeclaration(node)) {
      const spec = specifierOf(node);
      if (spec) out.push(spec);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const spec = specifierOf(node);
      if (spec) out.push(spec);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function normalizeSpecifier(spec: string): string {
  return spec.replace(/\.js$/, ".ts");
}

function resolveRelative(fromFile: string, spec: string): string {
  const normalized = normalizeSpecifier(spec);
  let resolved = join(dirname(fromFile), normalized).split("\\").join("/");
  if (resolved.startsWith("./")) resolved = resolved.slice(2);
  if (!resolved.endsWith(".ts") && !resolved.endsWith(".json")) resolved += ".ts";
  return resolved;
}

function isDoImplementation(spec: string): boolean {
  return /(^|\/)(tenant|agent)-do\.(ts|js)$/.test(spec);
}

test("only the Worker entries import tenant-do.ts or agent-do.ts at runtime", () => {
  const offenders: string[] = [];
  for (const { file, text } of sources()) {
    if (file === "index.ts") continue;
    for (const spec of runtimeImports(text, file)) {
      // entry-tenant.ts is the Worker entry for camelrun-v2-prod-tenant: it owns and exports TenantDO,
      // and must never import agent-do.ts.
      if (file === "entry-tenant.ts" && /(^|\/)tenant-do\.(ts|js)$/.test(spec)) continue;
      if (isDoImplementation(spec)) offenders.push(`${file} imports ${spec}`);
    }
  }
  assert.deepEqual(offenders, [], "import stubs from tenant-rpc.ts / agent/shared.ts, helpers and types from tenant/shared.ts");
});

test("model-ids.ts reaches neither the model catalog nor pi-ai at runtime", () => {
  const all = new Map(sources().map((s) => [s.file, s.text]));
  // The same retirement data feeds Console and the installer. Enforce that it stays a leaf with zero imports.
  const retirements = "../../shared/model-retirements.ts";
  all.set(retirements, readFileSync(join(SRC, retirements), "utf8"));
  assert.deepEqual(runtimeImports(all.get(retirements)!, retirements), []);
  const allowed = new Set(["model-ids.ts", "pi-ai-openai-ids.generated.ts", "types.ts", retirements]);
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    assert.ok(allowed.has(file), `model-ids.ts reaches ${file} at runtime`);
    for (const spec of runtimeImports(all.get(file)!, file)) {
      assert.ok(spec.startsWith("."), `${file} imports the package ${spec} at runtime`);
      visit(resolveRelative(file, spec));
    }
  };
  visit("model-ids.ts");
});
