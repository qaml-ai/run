/**
 * Decode responses with the SDK's own types. Each response body is written as a TypeScript literal checked with
 * `satisfies` against what the SDK method declares it returns, and one `tsc` program checks them all:
 *
 *   export const r = (<body>) satisfies Payload<ReturnType<typeof client.beta.agents.create>>;
 *
 * `Payload` unwraps the SDK's promise: a page is its items (`data`; the cursor fields are the page class's to read,
 * and it tolerates null and absent ones, so they are left to the run itself), a stream is an array of its events, a binary `Response` or `void` is not checked. `Loose` adds an index
 * signature at every object level, so fields the SDK does not know (camelRun's extensions, newer vendor fields) are
 * allowed, and everything else is the SDK's type: a missing required field, a wrong type or an unknown enum value is
 * an error.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const HERE = new URL("..", import.meta.url).pathname;

export interface TypeCase {
  key: string;
  sdkImport: string;
  method: string;
  body: unknown;
}

const HELPERS = `
export type Loose<T> =
  T extends readonly (infer U)[] ? Loose<U>[]
  : T extends (...a: any[]) => any ? T
  : T extends object ? { [K in keyof T]: Loose<T[K]> } & { [k: string]: unknown }
  : T;
export type Payload<R> =
  Awaited<R> extends infer A
    ? A extends { getPaginatedItems(): (infer I)[] } ? { data: Loose<I>[] } & { [k: string]: unknown }
    : A extends { controller: AbortController; [Symbol.asyncIterator](): AsyncIterator<infer E> } ? Loose<E>[]
    : A extends Response ? unknown
    : [A] extends [void | undefined] ? unknown
    : Loose<Omit<A, "_request_id" | "_workspace_id">>
    : never;
`;

/** Diagnostics per case key; an empty array means the body decodes. */
export function typecheck(cases: TypeCase[]): Map<string, string[]> {
  const dir = mkdtempSync(join(HERE, ".typecheck-"));
  try {
    writeFileSync(join(dir, "helpers.ts"), HELPERS);
    const files = new Map<string, string>();
    cases.forEach((c, i) => {
      const file = join(dir, `case${i}.ts`);
      writeFileSync(
        file,
        `import type { Payload } from "./helpers.ts";\nimport Client from ${JSON.stringify(c.sdkImport)};\ndeclare const client: Client;\n` +
          `export const r = (${JSON.stringify(c.body ?? null, null, 1)}) satisfies Payload<ReturnType<typeof client.${c.method}>>;\n`,
      );
      files.set(file, c.key);
    });
    const program = ts.createProgram([...files.keys()], {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      types: [],
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.asynciterable.d.ts"],
    });
    const out = new Map<string, string[]>();
    for (const [file, key] of files) {
      const sf = program.getSourceFile(file);
      const diags = sf ? [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)] : [];
      out.set(
        key,
        diags.map((d) => {
          const at = sf && d.start !== undefined ? jsonPath(sf, d.start) : "";
          return `${at ? `${at}: ` : ""}${flatten(d.messageText)}`;
        }),
      );
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The JSON path (`data[0].created_by`) of the literal node a diagnostic points at. */
function jsonPath(sf: ts.SourceFile, pos: number): string {
  let node: ts.Node | undefined;
  const find = (n: ts.Node) => {
    if (pos >= n.getStart(sf) && pos < n.getEnd()) {
      node = n;
      ts.forEachChild(n, find);
    }
  };
  find(sf);
  const parts: string[] = [];
  for (let n = node; n && !ts.isSatisfiesExpression(n); n = n.parent) {
    const parent = n.parent;
    if (parent && ts.isPropertyAssignment(parent) && parent.initializer === n) parts.unshift(JSON.parse(parent.name.getText(sf)) as string);
    else if (ts.isPropertyAssignment(n) && n.parent && !parts.length) parts.unshift(JSON.parse(n.name.getText(sf)) as string);
    else if (parent && ts.isArrayLiteralExpression(parent)) parts.unshift(`[${parent.elements.indexOf(n as ts.Expression)}]`);
  }
  return parts.join(".").replace(/\.\[/g, "[");
}

/**
 * Where and what: the property path the chain walks (`Types of property 'x' are incompatible`) and its innermost
 * message, not the outer "is not assignable" lines that restate the whole type.
 */
function flatten(m: string | ts.DiagnosticMessageChain): string {
  if (typeof m === "string") return tidy(m);
  const path: string[] = [];
  let c: ts.DiagnosticMessageChain | undefined = m;
  let leaf = m.messageText;
  while (c) {
    const prop = /^Types of property '([^']+)' are incompatible/.exec(c.messageText);
    if (prop) path.push(prop[1]!.replace(/^"(.*)"$/, "$1"));
    leaf = c.messageText;
    c = c.next?.[0];
  }
  return `${path.length ? `${path.join(".")}: ` : ""}${tidy(leaf)}`.slice(0, 400);
}

/** Without the index signature `Loose` adds everywhere. */
function tidy(m: string): string {
  return m.replace(/\(([^()]*) & \{ \[k: string\]: unknown; \}\)/g, "$1").replace(/ & \{ \[k: string\]: unknown; \}/g, "").slice(0, 400);
}
