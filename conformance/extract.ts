/**
 * Extract conformance cases from a vendor SDK's own generated tests.
 *
 *   node --experimental-strip-types extract.ts <vendor> <path to the vendor repo checked out at the SDK's tag>
 *
 * The Stainless/Castiron generated tests (`tests/api-resources/**`) call one SDK method per test with the vendor's
 * example payloads, against their mock server. Each such call becomes a case: the method path
 * (`beta.agents.create`), its arguments as JSON and the test it came from. The source is parsed, never run: arguments
 * are read from the syntax tree, and only literals are accepted (plus `toFile(Buffer.from(...), name)`, which becomes
 * `{ "$file": { content, name } }`). The request-options variant of a test (`{ path: '/_stainless_unknown_path' }`) keeps
 * its parameters and drops the path override; an exact duplicate of another case is dropped.
 *
 * Output: `cases/<vendor>.json`. Which test files are in scope is `vendors.json` (`include` / `exclude`).
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export interface Case {
  id: string;
  method: string;
  args: Json[];
  file: string;
  test: string;
}
export interface Vendor {
  label: string;
  sdk: string;
  version: string;
  repo: string;
  tag: string;
  commit: string;
  license: string;
  testsDir: string;
  include: string[];
  exclude: string[];
  excludeReason: string;
  /** Resource label for a method path: the longest matching prefix wins. */
  resources: Record<string, string>;
  client: { import: string; baseURLPath: string };
}

const HERE = new URL(".", import.meta.url).pathname;

export function loadVendors(): Record<string, Vendor> {
  return JSON.parse(readFileSync(join(HERE, "vendors.json"), "utf8")) as Record<string, Vendor>;
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(full));
    else if (e.name.endsWith(".test.ts")) out.push(full);
  }
  return out.sort();
}

function literal(node: ts.Expression, where: string): Json {
  if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return literal(node.expression, where);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((e) => literal(e, where));
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, Json> = {};
    for (const p of node.properties) {
      if (!ts.isPropertyAssignment(p)) throw new Error(`${where}: unsupported property ${p.getText()}`);
      const key = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name) ? p.name.text : null;
      if (key === null) throw new Error(`${where}: computed key ${p.name.getText()}`);
      out[key] = literal(p.initializer, where);
    }
    return out;
  }
  // toFile(Buffer.from('Example data'), 'README.md')
  if (ts.isCallExpression(node) && node.expression.getText() === "toFile") {
    const [buf, name] = node.arguments;
    if (buf && ts.isCallExpression(buf) && buf.expression.getText() === "Buffer.from" && buf.arguments[0]) {
      return { $file: { content: literal(buf.arguments[0], where), name: name ? literal(name, where) : "file" } };
    }
  }
  throw new Error(`${where}: not a literal: ${node.getText().slice(0, 120)}`);
}

/** The `client.<path>(...)` call inside a test body, and whether it carried a path override. */
function findCall(body: ts.Node): { method: string; args: ts.Expression[] } | null {
  let found: { method: string; args: ts.Expression[] } | null = null;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const text = n.expression.getText();
      if (text.startsWith("client.")) {
        found = { method: text.slice("client.".length), args: [...n.arguments] };
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return found;
}

/** The request-options argument of a "request options and params are passed correctly" test. */
function isPathOverride(node: ts.Expression): boolean {
  return (
    ts.isObjectLiteralExpression(node) &&
    node.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === "path" && ts.isStringLiteral(p.initializer) && p.initializer.text === "/_stainless_unknown_path")
  );
}

export function extract(vendorName: string, repoDir: string): Case[] {
  const vendor = loadVendors()[vendorName];
  if (!vendor) throw new Error(`unknown vendor ${vendorName}`);
  const testsRoot = join(repoDir, vendor.testsDir);
  const files = filesUnder(testsRoot).filter((f) => {
    const rel = relative(testsRoot, f);
    return vendor.include.some((p) => rel.startsWith(p)) && !vendor.exclude.some((p) => rel.startsWith(p));
  });
  const cases: Case[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const rel = relative(repoDir, file);
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && n.expression.getText() === "test" && n.arguments.length >= 2) {
        const name = literal(n.arguments[0]!, rel) as string;
        const call = findCall(n.arguments[1]!);
        if (!call) return;
        let args = call.args;
        if (args.length > 0 && isPathOverride(args[args.length - 1]!)) args = args.slice(0, -1);
        const where = `${rel} "${name}"`;
        const values = args.map((a) => literal(a, where));
        const key = `${call.method} ${JSON.stringify(values)}`;
        if (seen.has(key)) return;
        seen.add(key);
        const slug = name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
        let id = `${call.method}#${slug}`;
        for (let i = 2; cases.some((c) => c.id === id); i++) id = `${call.method}#${slug}-${i}`;
        cases.push({ id, method: call.method, args: values, file: rel, test: name });
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return cases;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [vendorName, repoDir] = process.argv.slice(2);
  if (!vendorName || !repoDir) {
    console.error("usage: extract.ts <vendor> <vendor repo dir>");
    process.exit(2);
  }
  const cases = extract(vendorName, repoDir);
  const vendor = loadVendors()[vendorName]!;
  const out = { vendor: vendorName, sdk: vendor.sdk, version: vendor.version, tag: vendor.tag, commit: vendor.commit, cases };
  writeFileSync(join(HERE, "cases", `${vendorName}.json`), JSON.stringify(out, null, 1) + "\n");
  console.log(`${vendorName}: ${cases.length} cases from ${vendor.sdk}@${vendor.version}`);
}
