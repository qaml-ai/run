/**
 * CI parity guard (`gap.md` §1.5):
 *  1. `v2/worker/src/mcp-parity.ts` is never imported by any runtime worker module (0 bytes in production bundle).
 *  2. Every registered `/v2`, `/v3`, Anthropic compat, OpenAI compat, and AgentCore compat route maps in `MCP_ROUTE_PARITY`
 *     to real hosted MCP tool(s) in the matching catalog or an explicit ratcheted allowlist.
 *  3. Every user-facing web console endpoint in `console/web/**` (excluding ops/admin/dev-gallery) resolves to a public
 *     REST route (accepting tenant API keys) or a ratcheted allowlist entry in `CONSOLE_ACTION_PARITY`.
 *  4. Self-tests verify the route matcher, AST console scanner, and `tool/action` validator.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CONSOLE_ACTION_PARITY,
  CONSOLE_ALLOWLIST_RATCHET,
  CONSOLE_TELEMETRY_ROUTES,
  MCP_ALLOWLIST_RATCHET,
  MCP_ROUTE_PARITY,
  type McpToolRef,
  type RatchetBucket,
  type RouteParityEntry,
} from "../worker/src/mcp-parity.ts";
import type { Env } from "../worker/src/types.ts";

function isToolMapping(entry: RouteParityEntry): entry is McpToolRef | readonly McpToolRef[] {
  return typeof entry === "string" || Array.isArray(entry);
}

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}",
      };
    }
    return nextResolve(specifier, context);
  },
});
const [
  { registeredAppRoutes },
  { createTenantMcpServer },
  { createV3McpServer },
  { registeredAnthropicRoutes },
  { registeredOpenAIRoutes },
  { registeredAgentCoreRoutes },
  { SCAN_LOGIN_PATH },
  { SCAN_LOGIN_ADMIN_PATH },
] = await Promise.all([
  import("../worker/src/index.ts"),
  import("../worker/src/hosted-mcp.ts"),
  import("../worker/src/v3-mcp.ts"),
  import("../worker/src/compat/anthropic/routes.ts"),
  import("../worker/src/compat/openai/routes.ts"),
  import("../worker/src/compat/agentcore/routes.ts"),
  import("../shared/scan-login.ts"),
  import("../worker/src/scan-login.ts"),
]);
hooks.deregister();

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const WORKER_SRC = join(REPO_ROOT, "v2", "worker", "src");
const CONSOLE_WEB = join(REPO_ROOT, "console", "web");

/** Hono middleware or lazy sub-app mount prefixes in `index.ts` (not standalone REST endpoints). */
const MIDDLEWARE_OR_LAZY_PREFIXES = new Set([
  "ALL *",
  "ALL /*",
  "ALL /oauth/authorize",
  "ALL /v2/admin/ops/*",
  "ALL /anthropic",
  "ALL /anthropic/*",
  "ALL /openai/v1",
  "ALL /openai/v1/*",
]);

const CONSOLE_EXCLUDED_FILES = new Set([
  "lib/ops.ts",
  "lib/api.ts",
  "pages/dev-gallery.tsx",
]);

function walkTsFiles(dir: string, root: string, exts: readonly string[]): Array<{ file: string; fullPath: string; text: string }> {
  const out: Array<{ file: string; fullPath: string; text: string }> = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (exts.some((ext) => entry.name.endsWith(ext))) {
        out.push({
          file: relative(root, fullPath).split("\\").join("/"),
          fullPath,
          text: readFileSync(fullPath, "utf8"),
        });
      }
    }
  };
  visit(dir);
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

function isIncludedConsoleFile(relPath: string): boolean {
  if (CONSOLE_EXCLUDED_FILES.has(relPath)) return false;
  if (relPath.startsWith("pages/ops/")) return false;
  if (/^(?:pages|lib)\/admin-/.test(relPath)) return false;
  return true;
}

// ============================================================================
// MCP Server Live Tool Enumeration + Tool Ref Validation
// ============================================================================

interface HostedToolInfo {
  actions: Set<string> | null;
}

async function listHostedMcpTools(authKind: "tenant" | "oauth", v3 = false): Promise<Map<string, HostedToolInfo>> {
  const mockEnv = {
    TENANT_DO: { idFromName: (name: string) => name, get: () => ({}) },
    MEDIA_BUCKET: {},
  } as unknown as Env;
  const server = v3 ? createV3McpServer(
    { publicOrigin: "https://run.camelai.com", rawBearer: null }, undefined, new Set(), text => text,
  ) : createTenantMcpServer(
    mockEnv,
    { waitUntil: () => {} },
    {
      publicOrigin: "https://run.camelai.com",
      auth: {
        kind: authKind,
        tenantId: "tnt_parity",
        keyId: authKind === "oauth" ? "grant_parity" : "key_parity",
        scopes: authKind === "oauth" ? ["agents", "mcp"] : ["*"],
      },
      runCreds: authKind === "oauth"
        ? { kind: "oauth", tenantId: "tnt_parity", grantId: "grant_parity" }
        : { kind: "tenant", tenantId: "tnt_parity", tokenHash: "hash_parity" },
    },
  );
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(
      new Request(`https://run.camelai.com/${v3 ? "v3" : "v2"}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    assert.equal(res.status, 200, `tools/list (${authKind}) failed with HTTP ${res.status}`);
    const payload = (await res.json()) as {
      result?: { tools?: Array<{ name: string; inputSchema?: { properties?: { action?: { enum?: unknown[] } } } }> };
    };
    const tools = payload.result?.tools ?? [];
    const map = new Map<string, HostedToolInfo>();
    for (const t of tools) {
      const enumVals = t.inputSchema?.properties?.action?.enum;
      const actions = Array.isArray(enumVals)
        ? new Set(enumVals.filter((v): v is string => typeof v === "string"))
        : null;
      map.set(t.name, { actions });
    }
    return map;
  } finally {
    await server.close();
  }
}

export function validateToolRef(ref: string, tools: ReadonlyMap<string, HostedToolInfo>): string | null {
  const parts = ref.split("/");
  if (parts.length > 2 || !parts[0]) {
    return `invalid MCP tool ref "${ref}" (expected "<tool>" or "<tool>/<action>")`;
  }
  const [toolName, actionName] = parts;
  const info = tools.get(toolName);
  if (!info) return `cites unknown MCP tool "${toolName}"`;
  if (actionName !== undefined) {
    if (!info.actions) return `cites action "${actionName}" on "${toolName}", which has no action enum`;
    if (!info.actions.has(actionName)) {
      return `cites unknown action "${actionName}" on "${toolName}" (valid: ${[...info.actions].join(", ")})`;
    }
  }
  return null;
}

// ============================================================================
// Route Matcher (for matching console URL templates against registered /v2 routes)
// ============================================================================

export function matchRegisteredV2Route(
  method: string,
  rawPath: string,
  candidates: ReadonlyArray<{ method: string; path: string }>,
): string | null {
  const cleanPath = rawPath.split("?")[0]!.replace(/^\/console(?=\/v2(?:\/|$))/, "");
  const actualSegs = cleanPath.split("/").filter(Boolean);
  let best: { key: string; score: number } | null = null;
  let tied = false;

  for (const cand of candidates) {
    if (cand.method !== method && cand.method !== "ALL") continue;
    const patSegs = cand.path.split("/").filter(Boolean);
    const wildcardIdx = patSegs.findIndex((s) => s.includes("{.+}"));
    let score = 0;
    let matched = true;

    if (wildcardIdx !== -1) {
      if (actualSegs.length <= wildcardIdx) continue;
      for (let i = 0; i < wildcardIdx; i++) {
        const p = patSegs[i]!;
        const a = actualSegs[i]!;
        if (p.startsWith(":")) score += 1;
        else if (p === a) score += 2;
        else { matched = false; break; }
      }
      if (matched) score += 1;
    } else {
      if (patSegs.length !== actualSegs.length) continue;
      for (let i = 0; i < patSegs.length; i++) {
        const p = patSegs[i]!;
        const a = actualSegs[i]!;
        if (p.startsWith(":")) score += 1;
        else if (p === a) score += 2;
        else { matched = false; break; }
      }
    }
    if (!matched) continue;
    const key = `${cand.method} ${cand.path}`;
    if (!best || score > best.score) {
      best = { key, score };
      tied = false;
    } else if (score === best.score && best.key !== key) {
      tied = true;
    }
  }
  if (!best || tied) return null;
  return best.key;
}

// ============================================================================
// Console AST Scanner (console/web/**)
// ============================================================================

interface HelperDef {
  file: string;
  params: string[];
  body: ts.ConciseBody;
  moduleConsts: Map<string, ts.Expression>;
}

interface FileSymbolTable {
  file: string;
  source: ts.SourceFile;
  apiNames: Set<string>;
  useApiNames: Set<string>;
  v2PathNames: Set<string>;
  importedConsts: Map<string, { file: string; expr: ts.Expression }>;
  importedHelpers: Map<string, HelperDef>;
  localConsts: Map<string, ts.Expression>;
  localHelpers: Map<string, HelperDef>;
}

export interface DiscoveredConsoleCall {
  file: string;
  line: number;
  method: string;
  rawUrl: string;
}

export interface ConsoleScanResult {
  calls: DiscoveredConsoleCall[];
  unresolved: Array<{ file: string; line: number; sourceText: string }>;
  sawAgentDeletionStatusUrl: boolean;
  sawSettingsSavePlanSteps: boolean;
}

function resolveImportTarget(fromFile: string, spec: string, allFiles: Set<string>): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = spec.slice(2);
  else if (spec.startsWith(".")) base = relative(CONSOLE_WEB, resolve(dirname(join(CONSOLE_WEB, fromFile)), spec)).split("\\").join("/");
  else return null;
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (allFiles.has(cand)) return cand;
  }
  return null;
}

function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isUndefinedLike(expr: ts.Expression): boolean {
  const u = unwrapExpr(expr);
  return (
    u.kind === ts.SyntaxKind.UndefinedKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(u) && u.text === "undefined")
  );
}

function collectReturnExprs(body: ts.ConciseBody, out: ts.Expression[] = []): ts.Expression[] {
  if (!ts.isBlock(body)) {
    out.push(body);
    return out;
  }
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    else ts.forEachChild(n, visit);
  };
  visit(body);
  return out;
}

function stripQuery(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

function cartesianJoin(left: string[], right: string[]): string[] {
  const out: string[] = [];
  for (const l of left) {
    for (const r of right) {
      out.push(l.includes("?") ? l : `${l}${r}`);
    }
  }
  return [...new Set(out)];
}

function buildConsoleSymbolTables(files: Array<{ file: string; text: string }>): Map<string, FileSymbolTable> {
  const fileSet = new Set(files.map((f) => f.file));
  const sources = new Map<string, ts.SourceFile>();
  const exportedConsts = new Map<string, Map<string, ts.Expression>>();
  const exportedHelpers = new Map<string, Map<string, HelperDef>>();
  const fileConsts = new Map<string, Map<string, ts.Expression>>();
  const fileHelpers = new Map<string, Map<string, HelperDef>>();

  for (const { file, text } of files) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    sources.set(file, sf);
    const consts = new Map<string, ts.Expression>();
    const helpers = new Map<string, HelperDef>();
    const expConsts = new Map<string, ts.Expression>();
    const expHelpers = new Map<string, HelperDef>();

    for (const stmt of sf.statements) {
      const isExported = Boolean(ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const init = unwrapExpr(decl.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            const def: HelperDef = {
              file,
              params: init.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : "")),
              body: init.body,
              moduleConsts: consts,
            };
            helpers.set(decl.name.text, def);
            if (isExported) expHelpers.set(decl.name.text, def);
          } else {
            consts.set(decl.name.text, decl.initializer);
            if (isExported) expConsts.set(decl.name.text, decl.initializer);
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        const def: HelperDef = {
          file,
          params: stmt.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : "")),
          body: stmt.body,
          moduleConsts: consts,
        };
        helpers.set(stmt.name.text, def);
        if (isExported) expHelpers.set(stmt.name.text, def);
      }
    }
    fileConsts.set(file, consts);
    fileHelpers.set(file, helpers);
    exportedConsts.set(file, expConsts);
    exportedHelpers.set(file, expHelpers);
  }

  const tables = new Map<string, FileSymbolTable>();
  for (const { file } of files) {
    const sf = sources.get(file)!;
    const apiNames = new Set<string>();
    const useApiNames = new Set<string>();
    const v2PathNames = new Set<string>();
    const importedConsts = new Map<string, { file: string; expr: ts.Expression }>();
    const importedHelpers = new Map<string, HelperDef>();

    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
      if (spec === "@/lib/api" || spec === "./api" || spec === "../lib/api") {
        for (const el of clause.namedBindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          const local = el.name.text;
          if (imported === "api") apiNames.add(local);
          else if (imported === "useApi") useApiNames.add(local);
          else if (imported === "v2Path") v2PathNames.add(local);
        }
      }
      const target = resolveImportTarget(file, spec, fileSet);
      if (!target) continue;
      const expC = exportedConsts.get(target);
      const expH = exportedHelpers.get(target);
      for (const el of clause.namedBindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        const local = el.name.text;
        if (expC?.has(imported)) importedConsts.set(local, { file: target, expr: expC.get(imported)! });
        if (expH?.has(imported)) importedHelpers.set(local, expH.get(imported)!);
      }
    }

    tables.set(file, {
      file,
      source: sf,
      apiNames,
      useApiNames,
      v2PathNames,
      importedConsts,
      importedHelpers,
      localConsts: fileConsts.get(file)!,
      localHelpers: fileHelpers.get(file)!,
    });
  }
  return tables;
}

function resolveExprToTemplates(
  expr: ts.Expression,
  table: FileSymbolTable,
  allTables: Map<string, FileSymbolTable>,
  localScope: Map<string, ts.Expression>,
  paramValues: Map<string, string[]>,
  depth = 0,
): string[] | null {
  if (depth > 16) return null;
  const u = unwrapExpr(expr);
  if (isUndefinedLike(u)) return [];
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return [u.text];

  if (ts.isTemplateExpression(u)) {
    let acc = [u.head.text];
    for (const span of u.templateSpans) {
      if (acc.every((p) => p.includes("?"))) break;
      const inner = resolveTemplateSpan(span.expression, table, allTables, localScope, paramValues, depth + 1);
      acc = cartesianJoin(acc, inner);
      acc = cartesianJoin(acc, [span.literal.text]);
    }
    return acc;
  }

  if (ts.isBinaryExpression(u)) {
    if (u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = resolveExprToTemplates(u.left, table, allTables, localScope, paramValues, depth + 1);
      if (l?.length && l.every(path => path.includes("?"))) return l;
      const r = resolveExprToTemplates(u.right, table, allTables, localScope, paramValues, depth + 1);
      if (!l || !r || !l.length || !r.length) return null;
      return cartesianJoin(l, r);
    }
    if (
      u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      u.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      const l = resolveExprToTemplates(u.left, table, allTables, localScope, paramValues, depth + 1) ?? [];
      const r = resolveExprToTemplates(u.right, table, allTables, localScope, paramValues, depth + 1) ?? [];
      const combined = [...l, ...r].filter(Boolean);
      return combined.length ? [...new Set(combined)] : null;
    }
    if (u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return resolveExprToTemplates(u.right, table, allTables, localScope, paramValues, depth + 1);
    }
    return null;
  }

  if (ts.isConditionalExpression(u)) {
    const t = resolveExprToTemplates(u.whenTrue, table, allTables, localScope, paramValues, depth + 1);
    const f = resolveExprToTemplates(u.whenFalse, table, allTables, localScope, paramValues, depth + 1);
    if (!t || !f) return null;
    return [...new Set([...t, ...f])];
  }

  if (ts.isIdentifier(u)) {
    if (paramValues.has(u.text)) return paramValues.get(u.text)!;
    const localInit = localScope.get(u.text) ?? table.localConsts.get(u.text);
    if (localInit) return resolveExprToTemplates(localInit, table, allTables, localScope, paramValues, depth + 1);
    const imported = table.importedConsts.get(u.text);
    if (imported) {
      const targetTable = allTables.get(imported.file) ?? table;
      return resolveExprToTemplates(imported.expr, targetTable, allTables, new Map(), new Map(), depth + 1);
    }
    return null;
  }

  // The v2 client keeps its route prefixes together in the API object in paths.ts.
  if (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression)) {
    const init = table.localConsts.get(u.expression.text) ?? table.importedConsts.get(u.expression.text)?.expr;
    const obj = init && unwrapExpr(init);
    if (obj && ts.isObjectLiteralExpression(obj)) {
      for (const prop of obj.properties) {
        if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === u.name.text &&
            ts.isStringLiteralLike(prop.initializer)) return [prop.initializer.text];
      }
    }
  }

  if (ts.isCallExpression(u) && ts.isIdentifier(u.expression)) {
    const fnName = u.expression.text;
    if (fnName === "encodeURIComponent") return [":param"];
    if (table.v2PathNames.has(fnName) && u.arguments[0]) {
      return resolveExprToTemplates(u.arguments[0], table, allTables, localScope, paramValues, depth + 1);
    }
    const helper = table.localHelpers.get(fnName) ?? table.importedHelpers.get(fnName);
    if (helper) {
      const helperTable = allTables.get(helper.file) ?? table;
      const nextParams = new Map<string, string[]>();
      helper.params.forEach((pName, idx) => {
        if (!pName) return;
        const arg = u.arguments[idx];
        if (!arg) {
          nextParams.set(pName, [":param"]);
          return;
        }
        const resolvedArg = resolveExprToTemplates(arg, table, allTables, localScope, paramValues, depth + 1);
        nextParams.set(pName, resolvedArg && resolvedArg.length ? resolvedArg : [":param"]);
      });
      const helperScope = new Map<string, ts.Expression>();
      if (ts.isBlock(helper.body)) {
        for (const stmt of helper.body.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name) && d.initializer) helperScope.set(d.name.text, d.initializer);
            }
          }
        }
      }
      const returns = collectReturnExprs(helper.body);
      const out: string[] = [];
      for (const ret of returns) {
        const res = resolveExprToTemplates(ret, helperTable, allTables, helperScope, nextParams, depth + 1);
        if (!res) return null;
        out.push(...res);
      }
      return [...new Set(out)];
    }
  }

  return null;
}

function resolveTemplateSpan(
  expr: ts.Expression,
  table: FileSymbolTable,
  allTables: Map<string, FileSymbolTable>,
  localScope: Map<string, ts.Expression>,
  paramValues: Map<string, string[]>,
  depth: number,
): string[] {
  const u = unwrapExpr(expr);
  if (ts.isConditionalExpression(u)) {
    const t = resolveTemplateSpan(u.whenTrue, table, allTables, localScope, paramValues, depth + 1);
    const f = resolveTemplateSpan(u.whenFalse, table, allTables, localScope, paramValues, depth + 1);
    return [...new Set([...t, ...f])];
  }
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return [u.text];
  if (ts.isIdentifier(u) && paramValues.has(u.text)) return paramValues.get(u.text)!;
  const resolved = resolveExprToTemplates(u, table, allTables, localScope, paramValues, depth + 1);
  if (resolved && resolved.length) return resolved;
  return [":param"];
}

function inferMethodFromInit(initArg: ts.Expression | undefined, fallback: string): string {
  if (!initArg) return fallback;
  const u = unwrapExpr(initArg);
  if (!ts.isObjectLiteralExpression(u)) return fallback;
  let methodProp: string | undefined;
  let hasBody = false;
  for (const prop of u.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
      if (prop.name.text === "method") {
        const val = unwrapExpr(prop.initializer);
        if (ts.isStringLiteralLike(val)) methodProp = val.text.toUpperCase();
      } else if (prop.name.text === "body") {
        hasBody = true;
      }
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "body") {
      hasBody = true;
    }
  }
  return methodProp ?? (hasBody ? "POST" : fallback);
}

function extractPlanAgentSaveSteps(
  sf: ts.SourceFile,
  table: FileSymbolTable,
  allTables: Map<string, FileSymbolTable>,
  calls: DiscoveredConsoleCall[],
): boolean {
  let found = false;
  const localConsts = new Map<string, ts.Expression>();
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "planAgentSave" && node.body) {
      found = true;
      for (const stmt of node.body.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.initializer) localConsts.set(decl.name.text, decl.initializer);
          }
        }
      }
      const walkPlan = (n: ts.Node) => {
        if (ts.isObjectLiteralExpression(n)) {
          let method: string | undefined;
          let pathExpr: ts.Expression | undefined;
          for (const prop of n.properties) {
            if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
            if (prop.name.text === "method" && ts.isStringLiteralLike(prop.initializer)) {
              method = prop.initializer.text.toUpperCase();
            } else if (prop.name.text === "path") {
              pathExpr = prop.initializer;
            }
          }
          if (method && pathExpr) {
            const urls = resolveExprToTemplates(pathExpr, table, allTables, localConsts, new Map());
            if (urls) {
              const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
              for (const rawUrl of urls) calls.push({ file: table.file, line, method, rawUrl: stripQuery(rawUrl) });
            }
          }
        }
        ts.forEachChild(n, walkPlan);
      };
      walkPlan(node.body);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

export function scanConsoleSources(files: Array<{ file: string; text: string }>): ConsoleScanResult {
  const allTables = buildConsoleSymbolTables(files);
  const calls: DiscoveredConsoleCall[] = [];
  const unresolved: Array<{ file: string; line: number; sourceText: string }> = [];
  let sawAgentDeletionStatusUrl = false;
  let sawSettingsSavePlanSteps = false;

  for (const table of allTables.values()) {
    const sf = table.source;
    if (table.file === "pages/agent/settings-save.ts") {
      if (extractPlanAgentSaveSteps(sf, table, allTables, calls)) sawSettingsSavePlanSteps = true;
    }

    const walk = (node: ts.Node, scope: Map<string, ts.Expression>, apiParamNames: Set<string>) => {
      if (ts.isBlock(node) || ts.isSourceFile(node)) {
        const nextScope = new Map(scope);
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.initializer) {
                nextScope.set(decl.name.text, decl.initializer);
              }
            }
          }
          walk(stmt, nextScope, apiParamNames);
        }
        return;
      }

      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
        const nextApiParams = new Set(apiParamNames);
        const nextScope = new Map(scope);
        for (const param of node.parameters) {
          if (ts.isIdentifier(param.name) && param.initializer && ts.isIdentifier(param.initializer) && table.apiNames.has(param.initializer.text)) {
            nextApiParams.add(param.name.text);
          }
        }
        if (node.body) walk(node.body, nextScope, nextApiParams);
        return;
      }

      if (ts.isJsxAttribute(node) && node.name.getText(sf) === "href" && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const expr = unwrapExpr(node.initializer.expression);
        if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && table.importedHelpers.has(expr.expression.text)) {
          const urls = resolveExprToTemplates(expr, table, allTables, scope, new Map());
          if (urls) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            for (const u of urls) {
              const clean = stripQuery(u);
              if (clean.startsWith("/console/auth/") || clean.startsWith("/console/v2/")) {
                calls.push({ file: table.file, line, method: "GET", rawUrl: clean });
              }
            }
          }
        }
      }

      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "EventSource" && node.arguments?.[0]) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const urls = resolveExprToTemplates(node.arguments[0], table, allTables, scope, new Map());
        if (!urls || !urls.every((u) => u.startsWith("/"))) {
          unresolved.push({ file: table.file, line, sourceText: node.getText(sf) });
        } else {
          for (const u of urls) calls.push({ file: table.file, line, method: "GET", rawUrl: stripQuery(u) });
        }
      }

      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const callee = node.expression.text;
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

        // Session and reporting actions also go through the v2 client. Its request takes
        // (path, signal, options). postReplay receives the path from the selected adapter.
        const v2Client = table.file.startsWith("lib/client/v2/");
        const replayView = table.file === "lib/client/replay-view.ts";
        const source = table.importedHelpers.get(callee)?.file;
        const replay = v2Client && source === "lib/client/replay-view.ts" && callee === "postReplay";
        const request = (v2Client || replayView) && source === "lib/client/adapter-request.ts" && callee === "request";
        if (request || replay || table.apiNames.has(callee) || apiParamNames.has(callee)) {
          const arg0 = node.arguments[0];
          if (arg0) {
            const u0 = unwrapExpr(arg0);
            if (table.file === "components/agent-dialogs.tsx" && u0.getText(sf) === "deletion.statusUrl") {
              sawAgentDeletionStatusUrl = true;
              calls.push({ file: table.file, line, method: "GET", rawUrl: "/v2/agents/:idOrKey/deletion" });
            } else if (table.file === "pages/agent/settings-save.ts" && u0.getText(sf) === "step.path") {
              // Covered statically by extractPlanAgentSaveSteps above.
            } else if (request && replayView && u0.getText(sf) === "path" && inferMethodFromInit(node.arguments[2], "GET") === "POST" &&
                ts.findAncestor(node, n => ts.isFunctionDeclaration(n) && n.name?.text === "postReplay")) {
              // The caller in the v2 adapter supplies the replay URL.
            } else {
              const method = replay ? "POST" : inferMethodFromInit(node.arguments[request ? 2 : 1], "GET");
              const urls = resolveExprToTemplates(arg0, table, allTables, scope, new Map());
              if (!urls || !urls.length || !urls.every((u) => u.startsWith("/"))) {
                unresolved.push({ file: table.file, line, sourceText: node.getText(sf).slice(0, 120) });
              } else {
                for (const u of urls) calls.push({ file: table.file, line, method, rawUrl: stripQuery(u) });
              }
            }
          }
          return;
        }

        if (table.useApiNames.has(callee)) {
          const arg0 = node.arguments[0];
          if (arg0) {
            const urls = resolveExprToTemplates(arg0, table, allTables, scope, new Map());
            if (!urls || !urls.length || !urls.every((u) => u.startsWith("/"))) {
              unresolved.push({ file: table.file, line, sourceText: node.getText(sf).slice(0, 120) });
            } else {
              for (const u of urls) calls.push({ file: table.file, line, method: "GET", rawUrl: stripQuery(u) });
            }
          }
          return;
        }

        if (callee === "fetch" && node.arguments[0]) {
          const arg0 = node.arguments[0];
          const method = inferMethodFromInit(node.arguments[1], "GET");
          const urls = resolveExprToTemplates(arg0, table, allTables, scope, new Map());
          if (!urls || !urls.length) {
            unresolved.push({ file: table.file, line, sourceText: node.getText(sf).slice(0, 120) });
          } else {
            for (const u of urls) {
              const clean = stripQuery(u);
              if (clean.startsWith("http://") || clean.startsWith("https://")) continue;
              if (!clean.startsWith("/")) {
                unresolved.push({ file: table.file, line, sourceText: node.getText(sf).slice(0, 120) });
              } else {
                calls.push({ file: table.file, line, method, rawUrl: clean });
              }
            }
          }
          return;
        }

        if (table.v2PathNames.has(callee) && node.arguments[0]) {
          const urls = resolveExprToTemplates(node.arguments[0], table, allTables, scope, new Map());
          if (!urls || !urls.length || !urls.every((u) => u.startsWith("/"))) {
            unresolved.push({ file: table.file, line, sourceText: node.getText(sf).slice(0, 120) });
          } else {
            for (const u of urls) calls.push({ file: table.file, line, method: "GET", rawUrl: stripQuery(u) });
          }
          return;
        }
      }

      ts.forEachChild(node, (child) => walk(child, scope, apiParamNames));
    };

    walk(sf, new Map(), new Set());
  }

  return { calls, unresolved, sawAgentDeletionStatusUrl, sawSettingsSavePlanSteps };
}

function canonicalizeConsoleAuthPath(rawPath: string): string {
  if (/^\/console\/auth\/invites\/[^/]+$/.test(rawPath)) return "/console/auth/invites/:token";
  if (/^\/console\/auth\/invites\/[^/]+\/accept$/.test(rawPath)) return "/console/auth/invites/:token/accept";
  if (/^\/console\/auth\/(github|google|:param)$/.test(rawPath)) return "/console/auth/:provider";
  return rawPath;
}

/**
 * AST-detects `/v2/team/*` routes in `v2/worker/src/team-routes.ts` whose handler (or local helper)
 * enforces `person(auth)` (`!auth.accountId` throws forbidden), rejecting tenant API keys.
 */
function detectConsoleOnlyV2Routes(): Set<string> {
  const filePath = join(WORKER_SRC, "team-routes.ts");
  const text = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile("team-routes.ts", text, ts.ScriptTarget.Latest, true);

  const fnNodes = new Map<string, ts.Node>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      fnNodes.set(stmt.name.text, stmt.body);
    }
  }

  const callsAccountGuard = new Set<string>();
  const bodyContainsAccountIdGuard = (n: ts.Node): boolean => {
    let found = false;
    const visit = (node: ts.Node) => {
      if (found) return;
      if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
        const operand = unwrapExpr(node.operand);
        if (ts.isPropertyAccessExpression(operand) && operand.name.text === "accountId") {
          found = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(n);
    return found;
  };
  for (const [name, body] of fnNodes) {
    if (bodyContainsAccountIdGuard(body)) callsAccountGuard.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, body] of fnNodes) {
      if (callsAccountGuard.has(name)) continue;
      let callsGuarded = false;
      const check = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && callsAccountGuard.has(node.expression.text)) {
          callsGuarded = true;
        }
        ts.forEachChild(node, check);
      };
      check(body);
      if (callsGuarded) {
        callsAccountGuard.add(name);
        changed = true;
      }
    }
  }

  const blocked = new Set<string>();
  const methods = new Map([["get", "GET"], ["post", "POST"], ["put", "PUT"], ["patch", "PATCH"], ["delete", "DELETE"]]);
  const visitRoutes = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "app"
    ) {
      const m = methods.get(node.expression.name.text);
      const arg0 = node.arguments[0];
      const arg1 = node.arguments[1];
      if (m && arg0 && ts.isStringLiteralLike(arg0) && arg1) {
        let usesGuard = false;
        const scanHandler = (n: ts.Node) => {
          if (usesGuard) return;
          if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && callsAccountGuard.has(n.expression.text)) {
            usesGuard = true;
            return;
          }
          ts.forEachChild(n, scanHandler);
        };
        scanHandler(arg1);
        if (usesGuard || bodyContainsAccountIdGuard(arg1)) {
          blocked.add(`${m} ${arg0.text}`);
        }
      }
    }
    ts.forEachChild(node, visitRoutes);
  };
  visitRoutes(sf);
  return blocked;
}

// ============================================================================
// Tests
// ============================================================================

test("v2/worker/src/mcp-parity.ts is never imported by any runtime worker module (0 bytes in bundle)", () => {
  const problems: string[] = [];
  const files = walkTsFiles(WORKER_SRC, WORKER_SRC, [".ts"]);
  const parityImportRe = /(?:^|[\\/])mcp-parity(?:\.(?:ts|js|mts|mjs))?$/;

  for (const { file, text } of files) {
    if (file === "mcp-parity.ts") continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const check = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        if (parityImportRe.test(node.moduleSpecifier.text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          problems.push(`${file}:${line} imports/exports "${node.moduleSpecifier.text}"`);
        }
      } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
        if ((isDynamicImport || isRequire) && parityImportRe.test(node.arguments[0].text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          problems.push(`${file}:${line} dynamically imports "${node.arguments[0].text}"`);
        }
      }
      ts.forEachChild(node, check);
    };
    check(sf);
  }
  assert.deepEqual(problems, [], `mcp-parity.ts must stay out of the runtime Worker bundle:\n${problems.join("\n")}`);
});

test("hosted MCP server exposes expected tenant and OAuth tools", async (t) => {
  const [tenantTools, oauthTools] = await Promise.all([
    listHostedMcpTools("tenant"),
    listHostedMcpTools("oauth"),
  ]);
  t.diagnostic(`Hosted MCP tools: ${tenantTools.size} tenant, ${oauthTools.size} oauth`);
  assert.ok(tenantTools.size >= 42, `Expected >= 42 tenant MCP tools, got ${tenantTools.size}`);
  assert.equal(tenantTools.has("get_billing"), true, "tenant MCP server should expose get_billing");
  assert.equal(MCP_ROUTE_PARITY["GET /v2/agents/:idOrKey/workflows"], "list_workflows");
  assert.ok(oauthTools.has("list_workflows"));
  assert.equal(oauthTools.has("get_billing"), false, "oauth MCP server must omit get_billing (disallowOAuth)");
  for (const name of oauthTools.keys()) {
    assert.equal(tenantTools.has(name), true, `OAuth tool "${name}" missing from tenant MCP server`);
  }
});

test("every registered REST and compat route maps in MCP_ROUTE_PARITY and respects the ratchet", async (t) => {
  const tenantTools = await listHostedMcpTools("tenant");
  const v3Tools = await listHostedMcpTools("tenant", true);

  const appRoutes = registeredAppRoutes()
    .filter((r) => r.method !== "OPTIONS" && !MIDDLEWARE_OR_LAZY_PREFIXES.has(`${r.method} ${r.path}`))
    .map((r) => `${r.method} ${r.path}`);
  appRoutes.push(`GET ${SCAN_LOGIN_PATH}`, `POST ${SCAN_LOGIN_ADMIN_PATH}`);

  const allRoutes = new Set<string>([
    ...appRoutes,
    ...registeredAnthropicRoutes().map((r) => `${r.method} ${r.path}`),
    ...registeredOpenAIRoutes().map((r) => `${r.method} ${r.path}`),
    ...registeredAgentCoreRoutes().map((r) => `${r.method} ${r.path}`),
  ]);

  const problems: string[] = [];
  const actualRatchet: Record<RatchetBucket, number> = Object.fromEntries(
    Object.keys(MCP_ALLOWLIST_RATCHET).map((k) => [k, 0]),
  ) as Record<RatchetBucket, number>;
  let mappedCount = 0;
  let naCount = 0;

  for (const routeKey of allRoutes) {
    if (!Object.hasOwn(MCP_ROUTE_PARITY, routeKey)) {
      problems.push(
        `Unmapped route "${routeKey}": add/wire a hosted MCP tool (v2/worker/src/hosted-mcp-<area>.ts) and map "${routeKey}" -> "<tool>" (or "<tool>/<action>") in v2/worker/src/mcp-parity.ts, or add an explicit { allow, category } entry with a reason if held back by security policy or N/A.`,
      );
    }
  }

  for (const [routeKey, entry] of Object.entries(MCP_ROUTE_PARITY)) {
    if (!allRoutes.has(routeKey)) {
      problems.push(`Stale entry in MCP_ROUTE_PARITY: "${routeKey}" is no longer registered. Remove it from v2/worker/src/mcp-parity.ts.`);
      continue;
    }

    if (isToolMapping(entry)) {
      const refs = typeof entry === "string" ? [entry] : entry;
      if (refs.length === 0) {
        problems.push(`MCP_ROUTE_PARITY["${routeKey}"] has an empty tool array; cite at least one MCP tool.`);
        continue;
      }
      for (const ref of refs) {
        const err = validateToolRef(ref, routeKey.includes(" /v3/") ? v3Tools : tenantTools);
        if (err) problems.push(`MCP_ROUTE_PARITY["${routeKey}"] ${err}.`);
      }
      mappedCount++;
      continue;
    }

    if (!entry.allow.trim()) {
      problems.push(`MCP_ROUTE_PARITY["${routeKey}"] has an empty allow reason.`);
    }
    if (entry.category === "na") {
      if (!entry.allow.startsWith("N/A:")) {
        problems.push(`MCP_ROUTE_PARITY["${routeKey}"] uses category "na" so allow must start with "N/A:".`);
      }
      if (entry.ratchet !== undefined || entry.backsV2Route !== undefined) {
        problems.push(`MCP_ROUTE_PARITY["${routeKey}"] has category "na" and must not set ratchet or backsV2Route.`);
      }
      naCount++;
      continue;
    }

    if (!entry.ratchet || !Object.hasOwn(MCP_ALLOWLIST_RATCHET, entry.ratchet)) {
      problems.push(`MCP_ROUTE_PARITY["${routeKey}"] must specify a valid ratchet bucket in MCP_ALLOWLIST_RATCHET.`);
      continue;
    }
    actualRatchet[entry.ratchet]++;

    if (entry.backsV2Route !== undefined) {
      if (!Object.hasOwn(MCP_ROUTE_PARITY, entry.backsV2Route)) {
        problems.push(`MCP_ROUTE_PARITY["${routeKey}"] backsV2Route "${entry.backsV2Route}" does not exist in MCP_ROUTE_PARITY.`);
      } else {
        const target = MCP_ROUTE_PARITY[entry.backsV2Route]!;
        if (isToolMapping(target)) {
          problems.push(
            `Stale v2-backed compat allowlist "${routeKey}": backing route "${entry.backsV2Route}" now maps to MCP tool(s). Map "${routeKey}" to the same tool(s) and lower MCP_ALLOWLIST_RATCHET.${entry.ratchet}.`,
          );
        }
      }
    }
  }

  for (const [bucket, cap] of Object.entries(MCP_ALLOWLIST_RATCHET) as Array<[RatchetBucket, number]>) {
    const actual = actualRatchet[bucket];
    if (actual > cap) {
      problems.push(
        `MCP_ALLOWLIST_RATCHET.${bucket} exceeded: found ${actual} allowlisted routes, cap is ${cap}. Do not grow the allowlist; add MCP tools for new routes.`,
      );
    } else if (actual < cap) {
      problems.push(
        `MCP_ALLOWLIST_RATCHET.${bucket} is stale: found ${actual} routes, cap says ${cap}. Lower MCP_ALLOWLIST_RATCHET.${bucket} to ${actual} in v2/worker/src/mcp-parity.ts.`,
      );
    }
  }

  const totalAllowlisted = Object.values(actualRatchet).reduce((a, b) => a + b, 0);
  t.diagnostic(`Routes: ${allRoutes.size} total (${mappedCount} mapped to MCP tools, ${naCount} N/A, ${totalAllowlisted} ratcheted allowlist)`);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("every console/web API call maps to a public REST route or ratcheted CONSOLE_ACTION_PARITY entry", (t) => {
  const consoleFiles = walkTsFiles(CONSOLE_WEB, CONSOLE_WEB, [".ts", ".tsx"])
    .filter(({ file }) => isIncludedConsoleFile(file))
    .map(({ file, text }) => ({ file, text }));

  const scan = scanConsoleSources(consoleFiles);
  const problems: string[] = [];

  if (!scan.sawAgentDeletionStatusUrl) {
    problems.push("Known dynamic call deletion.statusUrl in console/web/components/agent-dialogs.tsx is missing; update v2/tests/mcp-parity.test.ts.");
  }
  if (!scan.sawSettingsSavePlanSteps) {
    problems.push("Known planAgentSave steps in console/web/pages/agent/settings-save.ts are missing; update v2/tests/mcp-parity.test.ts.");
  }
  for (const u of scan.unresolved) {
    problems.push(`Unresolved console API call at console/web/${u.file}:${u.line}: ${u.sourceText}`);
  }

  const v2Candidates = registeredAppRoutes()
    .filter((r) => r.method !== "OPTIONS" && r.path.startsWith("/v2"));
  const vaultRoutes = [...registeredAnthropicRoutes(), ...registeredOpenAIRoutes()]
    .filter(r => r.path.includes("/v1/vaults") && r.method !== "ALL");
  const consoleOnlyV2Routes = detectConsoleOnlyV2Routes();
  assert.equal(consoleOnlyV2Routes.size > 0 || Number(CONSOLE_ALLOWLIST_RATCHET.console_only_bug) === 0, true);

  const discoveredEndpoints = new Set<string>();
  for (const call of scan.calls) {
    const cleanPath = call.rawUrl.replace(/^\/console(?=\/v2(?:\/|$))/, "");
    if (cleanPath.startsWith("/v2/") || cleanPath === "/v2") {
      const matched = matchRegisteredV2Route(call.method, cleanPath, v2Candidates);
      if (!matched) {
        problems.push(`Console call ${call.method} ${call.rawUrl} at console/web/${call.file}:${call.line} matches no registered /v2 route.`);
      } else {
        discoveredEndpoints.add(matched);
      }
    } else if (/^\/console\/(anthropic|openai)\/v1\/vaults/.test(cleanPath)) {
      const matched = matchRegisteredV2Route(call.method, cleanPath.slice("/console".length), vaultRoutes);
      if (matched) discoveredEndpoints.add(matched);
      else problems.push(`Unknown public vault route ${call.method} ${call.rawUrl}`);
    } else if (cleanPath.startsWith("/console/auth/")) {
      discoveredEndpoints.add(`${call.method} ${canonicalizeConsoleAuthPath(cleanPath)}`);
    } else {
      discoveredEndpoints.add(`${call.method} ${cleanPath}`);
    }
  }

  assert.ok(discoveredEndpoints.has("POST /v2/analytics/sql"), "The console must support tenant SQL.");

  // Legacy URLs must be exact aliases of a console action, with the same validation and authorization.
  const coveredByAlias = new Set<string>();
  for (const [legacy, canonical] of [
    ["/v2/experiments/:id/start", "/v2/experiments/:id/go-live"],
    ["/v2/experiments/:id/promote", "/v2/experiments/:id/apply"],
    ["/v2/improvements/:id/edit", "/v2/improvements/:id/save"],
    ["/v2/evals/suggestions/:id/save", "/v2/evals/suggestions/:id/accept"],
  ] as const) {
    const post = (path: string) => v2Candidates.find(r => r.path === path && r.method === "POST")?.handler;
    assert.ok(post(legacy));
    assert.equal(post(legacy), post(canonical), legacy);
    assert.ok(discoveredEndpoints.has(`POST ${canonical}`), canonical);
    coveredByAlias.add(`POST ${legacy}`);
  }
  for (const { method, path } of v2Candidates) {
    const covered = discoveredEndpoints.has(`${method} ${path}`) || coveredByAlias.has(`${method} ${path}`);
    if (path.startsWith("/v2/evals/sets") && !covered) problems.push(`Missing console action for ${method} ${path}`);
    if (path === "/v2/evals/work-breakdown" && !discoveredEndpoints.has(`${method} ${path}`)) {
      problems.push("The console must support eval work breakdowns.");
    }
    if (path.startsWith("/v2/experiments") && !covered) {
      problems.push(`Live experiments must support ${method} ${path} in the console.`);
    }
    if (path.startsWith("/v2/evals/suggestions") && !covered) {
      problems.push(`Suggested evals must support ${method} ${path} in the console.`);
    }
    if (path.startsWith("/v2/improvements") && !covered) {
      problems.push(`Improvements must support ${method} ${path} in the console.`);
    }
  }
  for (const endpoint of discoveredEndpoints) {
    if (!Object.hasOwn(CONSOLE_ACTION_PARITY, endpoint)) {
      problems.push(
        `Unmapped console endpoint "${endpoint}": prefer calling a public /v2 REST route (and map "${endpoint}": "<METHOD /v2/...>" in CONSOLE_ACTION_PARITY), or add an explicit { allow, category: "policy_human_auth" } entry in v2/worker/src/mcp-parity.ts if human browser auth only.`,
      );
    }
  }

  for (const endpoint of [
    "GET /v2/agents/:idOrKey/runs/:runId",
    "POST /v2/agents/:idOrKey/runs/:runId/replay",
    "GET /v2/evals/runs/:id",
    "POST /v2/evals/runs/:id/cancel",
  ]) {
    if (!discoveredEndpoints.has(endpoint)) problems.push(`Missing console action for replay: ${endpoint}`);
  }

  let publicCount = 0;
  let bugCount = 0;
  let policyCount = 0;

  for (const route of CONSOLE_TELEMETRY_ROUTES) {
    const parityEntry = MCP_ROUTE_PARITY[route];
    if (!parityEntry || isToolMapping(parityEntry) || parityEntry.category !== "na" || CONSOLE_ACTION_PARITY[route] !== route) {
      problems.push(`CONSOLE_TELEMETRY_ROUTES has "${route}": it must be an "na" route in MCP_ROUTE_PARITY that the console calls.`);
    }
  }

  for (const [endpoint, entry] of Object.entries(CONSOLE_ACTION_PARITY)) {
    if (!discoveredEndpoints.has(endpoint)) {
      problems.push(`Stale entry in CONSOLE_ACTION_PARITY: "${endpoint}" is no longer called by console/web/**. Remove it from v2/worker/src/mcp-parity.ts.`);
      continue;
    }

    if (typeof entry === "string") {
      const parityEntry = MCP_ROUTE_PARITY[entry];
      if (!parityEntry) {
        problems.push(`CONSOLE_ACTION_PARITY["${endpoint}"] points to unknown route "${entry}".`);
        continue;
      }
      // The console's own telemetry takes tenant keys (onboarding-events.test.ts) but has no MCP action.
      const telemetry = CONSOLE_TELEMETRY_ROUTES.has(entry) && entry === endpoint;
      if (!isToolMapping(parityEntry) && parityEntry.category === "na" && !telemetry) {
        problems.push(`CONSOLE_ACTION_PARITY["${endpoint}"] points to N/A route "${entry}"; console actions must map to public tenant REST routes.`);
      }
      if (consoleOnlyV2Routes.has(entry)) {
        problems.push(`CONSOLE_ACTION_PARITY["${endpoint}"] claims "${entry}" is public REST, but team-routes.ts rejects tenant API keys via person(auth).`);
      }
      publicCount++;
      continue;
    }

    if (!entry.allow.trim()) {
      problems.push(`CONSOLE_ACTION_PARITY["${endpoint}"] has an empty allow reason.`);
    }
    if (entry.category === "console_only_bug") {
      if (!consoleOnlyV2Routes.has(endpoint)) {
        problems.push(
          `Stale console_only_bug entry "${endpoint}": route now works with tenant API keys. Replace with "${endpoint}": "${endpoint}" and lower CONSOLE_ALLOWLIST_RATCHET.console_only_bug.`,
        );
      }
      bugCount++;
    } else if (entry.category === "policy_human_auth") {
      if (!endpoint.includes(" /console/auth/")) {
        problems.push(`CONSOLE_ACTION_PARITY["${endpoint}"] uses policy_human_auth outside /console/auth/.`);
      }
      policyCount++;
    }
  }

  if (bugCount !== CONSOLE_ALLOWLIST_RATCHET.console_only_bug) {
    problems.push(
      `CONSOLE_ALLOWLIST_RATCHET.console_only_bug mismatch: found ${bugCount}, ratchet says ${CONSOLE_ALLOWLIST_RATCHET.console_only_bug}.`,
    );
  }
  if (policyCount !== CONSOLE_ALLOWLIST_RATCHET.policy_human_auth) {
    problems.push(
      `CONSOLE_ALLOWLIST_RATCHET.policy_human_auth mismatch: found ${policyCount}, ratchet says ${CONSOLE_ALLOWLIST_RATCHET.policy_human_auth}.`,
    );
  }

  t.diagnostic(`Console endpoints: ${discoveredEndpoints.size} unique (${publicCount} public REST, ${bugCount} console-only bugs, ${policyCount} human-auth policy)`);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("parity scanner and validator self-tests", () => {
  // 1. Route matcher: literal specificity, playground key, wildcard skill slug
  const candidates = [
    { method: "GET", path: "/v2/webhooks/:id" },
    { method: "GET", path: "/v2/webhooks/notify-secret" },
    { method: "GET", path: "/v2/agents/:idOrKey" },
    { method: "PUT", path: "/v2/agents/:key" },
    { method: "GET", path: "/v2/skills/:slug{.+}" },
  ];
  assert.equal(matchRegisteredV2Route("GET", "/v2/webhooks/notify-secret", candidates), "GET /v2/webhooks/notify-secret");
  assert.equal(matchRegisteredV2Route("GET", "/v2/webhooks/:param", candidates), "GET /v2/webhooks/:id");
  assert.equal(matchRegisteredV2Route("GET", "/v2/agents/playground", candidates), "GET /v2/agents/:idOrKey");
  assert.equal(matchRegisteredV2Route("PUT", "/v2/agents/playground", candidates), "PUT /v2/agents/:key");
  assert.equal(matchRegisteredV2Route("GET", "/console/v2/skills/org/my-skill", candidates), "GET /v2/skills/:slug{.+}");

  // 2. Console AST scanner: methods, ternaries, v2Path, ignoring code strings, flagging dynamic calls
  const synthetic = scanConsoleSources([
    {
      file: "lib/demo.ts",
      text: `
        import { api, useApi, v2Path } from "@/lib/api";
        export const DEMO_PATH = "/v2/agents";
        export const itemPath = (id: string) => \`/v2/repos/\${encodeURIComponent(id)}/ls\`;
        export function Demo(flag: boolean, id: string, unknownVar: string) {
          useApi(flag ? "/v2/models" : undefined);
          api(DEMO_PATH, { body: { name: "x" } });
          api(itemPath(id), { method: "DELETE" });
          fetch(v2Path(\`/v2/agents/\${id}/events?follow=1\`));
          api("/console/custom-bff");
          const codeSnippet = 'await fetch("/v2/fake-snippet")';
          api(unknownVar);
          return codeSnippet;
        }
      `,
    },
  ]);
  assert.deepEqual(
    synthetic.calls.map((c) => `${c.method} ${c.rawUrl}`),
    [
      "GET /v2/models",
      "POST /v2/agents",
      "DELETE /v2/repos/:param/ls",
      "GET /v2/agents/:param/events",
      "GET /console/custom-bff",
    ],
  );
  assert.equal(synthetic.unresolved.length, 1);
  assert.match(synthetic.unresolved[0]!.sourceText, /unknownVar/);

  const client = scanConsoleSources([
    { file: "lib/client/adapter-request.ts", text: "export function request(path, signal, options) {}" },
    { file: "lib/client/replay-view.ts", text: `
      import { request } from "./adapter-request";
      export function postReplay(path, body) { return request(path, undefined, { method: "POST", body }); }
    ` },
    { file: "lib/client/v2/paths.ts", text: `
      export const API = { sql: "/v2/analytics/sql", agents: "/v2/agents" } as const;
      export const replayPath = id => API.agents + "/" + encodeURIComponent(id) + "/runs/abc/replay";
    ` },
    { file: "lib/client/v2/adapter.ts", text: `
      import { request } from "../adapter-request";
      import { postReplay } from "../replay-view";
      import { API, replayPath } from "./paths";
      request(API.sql, signal, { body });
      request(API.agents + "?" + query, signal);
      postReplay(replayPath(id), body);
      request(unknownPath, signal);
    ` },
  ]);
  assert.deepEqual(client.calls.map(c => `${c.method} ${c.rawUrl}`), [
    "POST /v2/analytics/sql", "GET /v2/agents", "POST /v2/agents/:param/runs/abc/replay",
  ]);
  assert.deepEqual(client.unresolved.map(u => u.sourceText), ["request(unknownPath, signal)"]);

  // 3. Tool/action validator
  const tools = new Map<string, HostedToolInfo>([
    ["list_models", { actions: null }],
    ["memory_stores_read", { actions: new Set(["list_stores", "get_store"]) }],
  ]);
  assert.equal(validateToolRef("list_models", tools), null);
  assert.equal(validateToolRef("memory_stores_read/list_stores", tools), null);
  assert.match(validateToolRef("missing_tool", tools) ?? "", /unknown MCP tool/);
  assert.match(validateToolRef("memory_stores_read/delete_store", tools) ?? "", /unknown action/);
  assert.match(validateToolRef("list_models/anything", tools) ?? "", /no action enum/);
});
