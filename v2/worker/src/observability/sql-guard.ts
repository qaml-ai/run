import { SQL_MAX_LIMIT, SQL_MAX_QUERY_CHARS } from "../../../shared/observability.ts";
import { apiError } from "../lib/error-codes.ts";
import { redactSecretPatterns } from "../lib/secret-patterns.ts";
import { type ALL_TENANTS, getSqlTableSpec, SQL_TABLE_SPECS, tenantLeaf, type LogicalSqlTableName as Table } from "./sql-tables.ts";

export const SQL_DEFAULT_LIMIT = 100;
export { SQL_MAX_LIMIT, SQL_MAX_QUERY_CHARS };

export interface GuardedSqlOptions {
  tenantId: string | typeof ALL_TENANTS;
  defaultLimit?: number;
  maxLimit?: number;
  oauthTotalsOnly?: boolean;
}
export interface GuardedSqlResult {
  sql: string;
  limit: number;
  probeLimit: number;
  referencedTables: Table[];
  unavailableTables: Table[];
  hasAggregate: boolean;
}

function reject(message: string): never {
  throw apiError("sql_query_rejected", redactSecretPatterns(message.slice(0, SQL_MAX_QUERY_CHARS)));
}
function forbidden(): never {
  throw apiError("forbidden", "OAuth sessions may only query ungrouped account spend totals. " +
    "Omit restricted fields or use SELECT SUM(cost_usd) FROM runs. " +
    "Filter spend only by UTC midnight bounds on one time column (>= start, < end).");
}

const keyword = /^(select|distinct|from|as|where|group|by|having|order|asc|desc|nulls|first|last|limit|offset|inner|left|outer|right|full|cross|natural|join|on|with|true|false|null|case|when|then|else|end|exists|and|or|not|is|like|in|between)$/;
const blocked = /^(union|intersect|except|recursive|insert|update|delete|drop|alter|create|replace|merge|truncate|pragma|attach|detach|vacuum|explain|analyze|copy|call|execute|prepare|grant|revoke|begin|commit|rollback|savepoint|release|set|use|show|describe|values|returning|into|outfile|dumpfile|load_extension|randomblob|zeroblob|information_schema|sqlite_master|sqlite_temp_master|sqlite_schema|pg_catalog|sys)$/;

const aggregates = ["count", "sum", "avg", "min", "max", "approx_distinct"];
const scalars = ["coalesce", "nullif", "lower", "upper", "substr", "substring", "length", "trim", "abs", "round", "date_trunc"];
const castTypes = ["text", "varchar", "integer", "int", "bigint", "real", "double", "float", "boolean", "timestamp"];

function tokenize(raw: string) {
  if (typeof raw !== "string" || raw.length > SQL_MAX_QUERY_CHARS) reject(`Send one SELECT of up to ${SQL_MAX_QUERY_CHARS} characters.`);
  const s = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""), ts: string[] = [];
  if (!s || s.includes("\0")) reject("Send one SELECT without null characters.");
  const lex = /[ \t\r\n]+|'(?:[^']|'')*'|"[a-z_]\w*"|[a-z_]\w*|\d+(?:\.\d+)?|--|\/\*|\*\/|<>|!=|<=|>=|\|\||[(),.+*\/%=<>-]/iy;
  for (let i = 0; i < s.length; i = lex.lastIndex) {
    if (s[i] === ";" && i === s.length - 1) break;
    if (s[i] === ";") reject("Send one SELECT at a time. Only the final semicolon is allowed.");
    const t = lex.exec(s)?.[0] ?? reject(`Check character ${i + 1}. Use simple names and single quotes around text.`);
    if (/^\s/.test(t)) continue;
    if (/^(--|\/\*|\*\/)$|\\/.test(t)) reject("Remove SQL comments and backslashes. Use two single quotes to escape a quote in text.");
    const id = t[0] === "'" ? t : t.toLowerCase().replaceAll('"', "");
    if (blocked.test(id)) reject(`${id.toUpperCase()} is not allowed. Use one read-only SELECT over tenant tables.`);
    if (t[0] === '"' && keyword.test(id)) reject(`${id} is reserved. Choose another name or use single quotes for text.`);
    ts.push(id);
  }
  return ts;
}

// Bind expression nodes after FROM. Only outer SUM can grant cost access.
type Mode = "" | "select" | "wrap" | "cost" | "agg" | "order";
type Expr = ((mode?: Mode) => string) & { col?: string; ordinal?: number };
type Columns = Map<string, boolean>; // true for OAuth-restricted columns
type Scope = Map<string, Columns>;
const child = (m?: Mode) => m === "agg" ? m : "";
function seq(...parts: (string | Expr)[]): Expr {
  return m => parts.map(p => typeof p === "string" ? p : p(child(m))).join(" ");
}

export function guardAndRewriteSql(rawSql: string, opts: GuardedSqlOptions): GuardedSqlResult {
  const ts = tokenize(rawSql), oauth = opts.oauthTotalsOnly === true;
  // Avoid reading run_indexed for terminal-only queries. The tokenizer
  // normalizes quoted identifiers and case before any column binding.
  const needsIndex = ts.some((t, i) => t === "user_id" || t === "goal_hits" || (t === "*" && ts[i - 1] !== "("));
  const refs = new Set<Table>(), ctes = new Map<string, { name: string; output: Columns }>();
  const max = Math.min(opts.maxLimit ?? SQL_MAX_LIMIT, SQL_MAX_LIMIT);
  let pos = 0, level = 0, limit = 0, probeLimit = 0, hasAggregate = false;
  const peek = () => ts[pos] ?? "";
  const take = (s: string) => peek() === s && !!ts[pos++];
  const where = () => !peek() ? "at the end of the query" : peek().startsWith("'") ? "before the text literal" : `before '${peek()}'`;
  const need = (s: string) => take(s) ? s.toUpperCase() : reject(`Expected ${s.toUpperCase()} ${where()}.`);
  const match = (re: RegExp) => re.test(peek()) ? ts[pos++] : "";
  const ident = () => !keyword.test(peek()) && match(/^[a-z_]/);
  const id = () => ident() || reject(`Add a column, table or alias name ${where()}.`);
  const alias = () => take("as") ? id() : ident() || "";
  function list<T>(parse: () => T) {
    const out = [parse()];
    while (take(",")) out.push(parse());
    return out;
  }
  function uint(clause: string, min: number, cap: number) {
    const n = Number(match(/^\d+$/) || NaN);
    return n >= min && n <= cap ? n : reject(`Use a whole number from ${min} to ${cap} for ${clause}.`);
  }
  if (!Number.isSafeInteger(max) || max < 1) reject(`Use a limit from 1 to ${SQL_MAX_LIMIT}.`);
  // Bound growth from repeating long qualifiers during wildcard expansion.
  let expanded = 0;
  function expand(text: string) {
    expanded += text.length;
    if (expanded > 256 * 1024) reject("The expanded query is too long. Select fewer columns or shorten aliases.");
    return text;
  }
  const visible = (cols: Columns) => [...cols].filter(([, restricted]) => !oauth || !restricted).map(([n]) => n);

  function select(depth: number, parents: Scope[] = []): { sql: string; output: Columns } {
    if (depth > 4) reject("Use at most four levels of nested queries.");
    need("select");
    let sql = take("distinct") ? "SELECT DISTINCT " : "SELECT ";
    const scope = new Map<string, Columns>(), output: Columns = new Map();
    let spend = false, width = 0;
    let unsafeForSpend = false;

    function unknownSource(a: string): never {
      reject(`Unknown source '${a}'. Use one of these table names or aliases: ${[...scope.keys()].join(", ")}.`);
    }
    function unknownColumn(n: string, sources: Iterable<[string, Columns]>): never {
      let message = `Unknown column '${n}'.`;
      for (const [key, cols] of sources) {
        const names = visible(cols);
        const available = names.filter(name => name && !name.includes("."));
        if (available.length < names.length) message += ` Give columns in '${key}' simple names with AS in the inner SELECT to reference them here.`;
        if (available.length) message += ` Available columns in ${key}: ${available.join(", ")}.`;
        if (message.length >= SQL_MAX_QUERY_CHARS) break;
      }
      reject(message);
    }

    function column(n: string, a = ""): Expr {
      const ref: Expr = m => {
        if (!a && m === "order" && output.has(n)) {
          return n;
        }
        // The nearest binding wins. A local alias shadows the entire outer
        // relation, including columns that the local relation doesn't have.
        let key = "", restricted = false;
        for (const frame of [scope, ...parents]) {
          for (const [alias, cols] of frame) {
            if (a && alias !== a) continue;
            if (!cols.has(n)) {
              if (a) unknownColumn(a + "." + n, [[a, cols]]);
              continue;
            }
            if (key) {
              if (oauth && (restricted || cols.get(n))) forbidden();
              reject(`Column '${n}' is ambiguous. Use ${key}.${n} or ${alias}.${n}.`);
            }
            key = alias;
            restricted = cols.get(n)!;
          }
          if (key) break;
        }
        if (!key && a) unknownSource(a);
        if (!key) unknownColumn(n, scope);
        if (oauth && restricted) {
          if (m !== "cost" || n !== "cost_usd" || depth) forbidden();
          spend = true;
        }
        unsafeForSpend ||= m !== "agg" && m !== "cost";
        // Only generated wildcard labels contain dots, e.g. sub."runs.status".
        return expand(key + "." + (n.includes(".") ? `"${n}"` : n));
      };
      ref.col = n;
      return ref;
    }

    // A scalar subquery can precede its enclosing FROM. Save its token
    // range and bind it when the enclosing expression is rendered. Derived
    // tables and CTEs, unlike expression subqueries, never inherit scope.
    function nested(): Expr {
      unsafeForSpend = true;
      const start = pos;
      for (let open = 1; open;) {
        const token = ts[pos++] ?? reject("Close the subquery with ')'.");
        if (token === "(") open++;
        if (token === ")") open--;
      }
      const end = pos;
      return () => {
        const resume = pos;
        pos = start;
        const q = select(depth + 1, [scope, ...parents]);
        need(")");
        if (pos !== end) reject("Check the parentheses around the subquery.");
        pos = resume;
        return "(" + q.sql + ")";
      };
    }

    function atom(): Expr {
      const lit = match(/^('|\d|true$|false$|null$)/);
      if (lit) {
        const literal: Expr = () => lit;
        if (/^\d+$/.test(lit)) literal.ordinal = Number(lit);
        return literal;
      }
      const exists = take("exists");
      if (exists || peek() === "(") {
        need("(");
        if (exists || peek() === "select") {
          const q = nested();
          return () => (exists ? "EXISTS " : "") + q();
        }
        const arg = expr();
        need(")");
        const parens: Expr = m => "(" + arg(m) + ")";
        parens.ordinal = arg.ordinal;
        return parens;
      }
      if (take("case")) {
        const parts: (Expr | string)[] = ["CASE"];
        do parts.push(need("when"), expr(), need("then"), expr());
        while (peek() === "when");
        if (take("else")) parts.push("ELSE", expr());
        return seq(...parts, need("end"));
      }
      const fn = id();
      if (!take("(")) return take(".") ? column(id(), fn) : column(fn);
      if (fn === "cast") {
        const arg = expr();
        need("as");
        if (!castTypes.includes(peek())) reject(`Cast to one of these types: ${castTypes.join(", ").toUpperCase()}.`);
        const type = ts[pos++];
        need(")");
        return m => "CAST(" + arg(child(m)) + " AS " + type.toUpperCase() + ")";
      }
      const agg = aggregates.includes(fn);
      hasAggregate ||= agg;
      if (!agg && !scalars.includes(fn)) {
        reject(`Unknown function '${fn}'. Use one of: ${[...aggregates, "cast", ...scalars].join(", ").toUpperCase()}.`);
      }
      if (fn === "count" && take("*")) {
        need(")");
        return () => "COUNT(*)";
      }
      const uniq = fn === "count" && take("distinct");
      const unit = ts[pos + 1] === "," ? peek() : "", args = list(expr);
      need(")");
      if (agg && args.length !== 1) reject(`Pass one argument to ${fn.toUpperCase()}.`);
      if (fn === "date_trunc" && (args.length !== 2 || !/^'(year|quarter|month|week|day|hour|minute|second)'$/i.test(unit))) {
        reject("Use DATE_TRUNC('day', ts) with year, quarter, month, week, day, hour, minute or second.");
      }
      return m => {
        const sum = m === "select" || m === "wrap";
        const mode = sum && fn === "sum" ? "cost" : agg ? "agg" : child(m);
        return fn.toUpperCase() + "(" + (uniq ? "DISTINCT " : "") +
          args.map((arg, i) => arg(!i && sum && /^(round|coalesce)$/.test(fn) ? "wrap" : mode)).join(", ") + ")";
      };
    }

    // Keep expression tokens separate when emitting unary signs and operators.
    function expr(): Expr {
      if (++level > 128) reject("Reduce expression nesting to 128 levels or fewer.");
      const parts: (Expr | string)[] = [];
      let between = false;
      do {
        while (/^(not|[+-])$/.test(peek())) parts.push(ts[pos++].toUpperCase());
        parts.push(atom());
        while (take("is")) {
          parts.push(take("not") ? "IS NOT NULL" : "IS NULL");
          need("null");
        }
        if (take("not")) {
          if (!/^(in|like|between)$/.test(peek())) reject("After a value, use NOT IN, NOT LIKE or NOT BETWEEN.");
          parts.push("NOT");
        }
        if (take("in")) {
          need("(");
          parts.push("IN");
          if (peek() === "select") parts.push(nested());
          else {
            const args = list(expr);
            need(")");
            parts.push(m => "(" + args.map(a => a(m)).join(", ") + ")");
          }
        } else if (take("between")) {
          if (between) reject("Use BETWEEN lower_bound AND upper_bound.");
          between = true;
          parts.push("BETWEEN");
          continue;
        }
        const op = match(/^(and|or|like|[+*\/%=<>-]|<>|!=|<=|>=|\|\|)$/);
        if (!op) break;
        if (op === "and") between = false;
        parts.push(op.toUpperCase());
      } while (true);
      if (between) reject("Use BETWEEN lower_bound AND upper_bound.");
      level--;
      if (parts.length === 1) return parts[0] as Expr;
      const result = seq(...parts);
      const last = parts.at(-1);
      if (typeof last === "function" && last.ordinal !== undefined && parts.slice(0, -1).every(p => p === "+" || p === "-")) {
        result.ordinal = parts.includes("-") ? -last.ordinal : last.ordinal;
      }
      return result;
    }

    function emit(name: string, value: string) {
      width++;
      if (output.has(name) && (depth || name)) {
        if (!name) reject("Give each expression in the subquery a name with AS.");
        reject(`Duplicate output column '${name}'. Select it once or give each expression a different name with AS.`);
      }
      output.set(name, false);
      return value;
    }
    const items = list(() => {
      if (peek() === "*" || ts[pos + 1] === "." && ts[pos + 2] === "*") {
        const a = peek() === "*" ? "" : id();
        if (a) need(".");
        need("*");
        return () => {
          const fields: string[] = [];
          for (const key of a ? [a] : scope.keys()) {
            const cols = scope.get(key) ?? unknownSource(key);
            if (cols.has("")) reject(`Name each expression in '${key}' with AS before selecting *.`);
            for (const n of visible(cols)) {
              const ref = column(n, key)();
              const name = scope.size > 1 ? key + "." + n : n;
              fields.push(emit(name, name === n ? ref : ref + expand(` AS "${name}"`)));
            }
          }
          return fields.join(", ") || reject("Select at least one permitted column.");
        };
      }
      const value = expr(), as = alias();
      return () => {
        const sql = value(depth ? "" : "select");
        return emit(as || value.col || "", sql + (as ? " AS " + as : ""));
      };
    });
    need("from");
    function source() {
      const sub = take("(") && select(depth + 1);
      if (sub) need(")");
      const name = sub ? "" : id(), a = alias() || name;
      if (!a) reject("Give the subquery a name, for example FROM (SELECT run_id FROM runs) AS r.");
      if (scope.has(a)) reject(`Source '${a}' appears twice. Give each table a different alias with AS.`);
      if (peek() === "(" || peek() === ".") reject(`Use a short table name without a schema or function: ${Object.keys(SQL_TABLE_SPECS).join(", ")}.`);
      const cte = ctes.get(name);
      let render = () => sub ? `(${sub.sql})` : cte!.name;
      let cols = sub ? sub.output : cte?.output;
      if (cols) unsafeForSpend = true;
      if (!cols) {
        const spec = getSqlTableSpec(name) ??
          reject(`Unknown table '${name}'. Use one of: ${[...Object.keys(SQL_TABLE_SPECS), ...ctes.keys()].join(", ")}.`);
        refs.add(spec.logicalName);
        cols = new Map(spec.columns.map(c => [c, spec.restricted.includes(c)]));
        render = () => tenantLeaf(spec, spec.columns.filter(c => {
          if (name === "runs" && !needsIndex && (c === "user_id" || c === "goal_hits")) return false;
          return !oauth || !spec.restricted.includes(c) || (spend && c === "cost_usd");
        }), opts.tenantId);
      }
      scope.set(a, cols);
      return () => render() + " AS " + a;
    }
    const from = source();
    let joins = "";
    while (/^(inner|left|join)$/.test(peek())) {
      const left = take("left");
      take(left ? "outer" : "inner");
      need("join");
      joins += (left ? " LEFT JOIN " : " JOIN ") + source()() + " " + need("on") + " " + expr()();
      unsafeForSpend = true;
    }
    if (/^(,|cross|right|full|natural)$/.test(peek())) reject("Combine tables with JOIN or LEFT JOIN and an ON condition.");
    sql += items.map(p => p()).join(", ") + " FROM " + from() + joins;
    if (spend && (unsafeForSpend || ctes.size)) forbidden();
    if (take("where")) {
      sql += " WHERE ";
      if (!spend) sql += expr()();
      else {
        // OAuth permits only an account time window. General WHERE
        // expressions can isolate individual charges, even without GROUP BY.
        const terms: string[] = [];
        let timeColumn = "";
        do {
          const first = ident() || forbidden();
          const qualified = take(".");
          const name = qualified ? id() : first;
          if (!/^(ts|started_at|ended_at)$/.test(name)) forbidden();
          if (timeColumn && name !== timeColumn) forbidden();
          timeColumn = name;
          const ref = column(name, qualified ? first : "")();
          const op = match(/^(>=|<)$/) || forbidden();
          const value = match(/^'\d{4}-\d\d-\d\dT00:00:00(?:\.000)?Z'$/) || forbidden();
          const instant = new Date(value.slice(1, -1)).toJSON();
          if (instant?.slice(0, 10) !== value.slice(1, 11)) forbidden();
          terms.push(ref + " " + op + " '" + instant + "'");
        } while (take("and"));
        if (peek() && !/^(limit|offset)$/.test(peek())) forbidden();
        sql += terms.join(" AND ");
      }
    }
    for (const key of ["group", "having", "order"]) {
      if (!take(key)) continue;
      if (spend) forbidden();
      sql += " " + key.toUpperCase() + " ";
      if (key === "having") sql += expr()("order");
      else sql += need("by") + " " + list(() => {
        const value = expr();
        if (value.ordinal !== undefined && (value.ordinal < 1 || value.ordinal > width)) {
          reject(`Use a column name or a position from 1 to ${width} in ${key.toUpperCase()} BY.`);
        }
        let term = value("order");
        if (key === "order") {
          const dir = match(/^(asc|desc)$/);
          if (dir) term += " " + dir.toUpperCase();
          if (take("nulls")) term += " NULLS " + (match(/^(first|last)$/) || reject("Use NULLS FIRST or NULLS LAST.")).toUpperCase();
        }
        return term;
      }).join(", ");
    }
    let n = take("limit") ? uint("LIMIT", 1, SQL_MAX_LIMIT) : 0;
    if (!depth) {
      limit = Math.min(n || (opts.defaultLimit ?? SQL_DEFAULT_LIMIT), max);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) reject(`Use a limit from 1 to ${max}.`);
      n = probeLimit = limit + 1;
    }
    if (n) sql += " LIMIT " + n;
    if (take("offset")) sql += " OFFSET " + uint("OFFSET", 0, 10_000);
    return { sql, output };
  }

  let sql = "";
  if (take("with")) {
    sql = "WITH " + list(() => {
      const name = id();
      if (ctes.has(name) || getSqlTableSpec(name)) reject(`'${name}' already names a table. Choose another name in WITH.`);
      need("as");
      need("(");
      const q = select(1);
      need(")");
      // Only server-generated CTE identifiers may appear as bare sources.
      const internal = "cte_" + ctes.size;
      ctes.set(name, { name: internal, output: q.output });
      return internal + " AS (" + q.sql + ")";
    }).join(", ") + " ";
  }
  sql += select(0).sql;
  if (peek()) reject(`End the query ${where()} or put clauses in this order: WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, OFFSET.`);
  const referencedTables = [...refs];
  const unavailableTables = referencedTables.filter(t => !getSqlTableSpec(t)!.available);
  return { sql, limit, probeLimit, referencedTables, unavailableTables, hasAggregate };
}
