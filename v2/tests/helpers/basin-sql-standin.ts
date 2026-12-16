import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

type FailMode = "none" | "unauthorized" | "unavailable";
type Row = Record<string, unknown>;
type Field = { name: string; type: string };
type OptionalTable = "admission_events" | "outcomes" | "events";

function fields(stream: string): Field[] {
  const url = new URL(`../../config/analytics-${stream}-schema.json`, import.meta.url);
  // Pipelines calls the scalar "bool". The SQL result schema calls it "boolean".
  return JSON.parse(readFileSync(url, "utf8")).fields.map((field: Field) =>
    field.type === "bool" ? { ...field, type: "boolean" } : field);
}

function quote(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function bind(value: unknown) {
  if (value == null) return null;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number") return value;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function dateTrunc(unit: SQLOutputValue, value: SQLOutputValue) {
  if (value == null) return null;
  const d = new Date(String(value));
  const part = String(unit).toLowerCase();
  const index = ["year", "quarter", "month", "week", "day", "hour", "minute", "second"].indexOf(part);
  if (index < 0) throw new Error("Unsupported date_trunc unit");
  if (index === 0) d.setUTCMonth(0, 1);
  if (index === 1) d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3, 1);
  if (index === 2) d.setUTCDate(1);
  if (index === 3) d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  if (index <= 4) d.setUTCHours(0);
  if (index <= 5) d.setUTCMinutes(0);
  if (index <= 6) d.setUTCSeconds(0);
  d.setUTCMilliseconds(0);
  return d.toISOString();
}

export async function startBasinSqlStandin(opts: {
  authToken?: string;
  warehouse?: string;
  failMode?: FailMode;
} = {}) {
  const warehouse = opts.warehouse ?? "testacc_camelrun-v2-analytics";
  const token = opts.authToken ?? "test-token";
  let failMode = opts.failMode ?? "none";
  const recordedQueries: string[] = [];
  const tables = new Map<string, Field[]>([
    ["runs", fields("pipeline")], ["calls", fields("calls")], ["errors", fields("errors")],
  ]);
  const db = new DatabaseSync(":memory:");
  db.exec("ATTACH DATABASE ':memory:' AS camelrun");
  db.function("date_trunc", dateTrunc);
  // Small fixtures allow an exact distinct count, with one set per group.
  // Node 22 keeps aggregate state in JS, though @types/node constrains it to SQL inputs.
  type Seen = Set<SQLOutputValue>;
  const distinct = {
    start: () => new Set<SQLOutputValue>(),
    step: (seen: Seen, value: SQLOutputValue) => value === null ? seen : seen.add(value),
    result: (seen: Seen) => seen.size,
  };
  db.aggregate("approx_distinct", distinct as unknown as Parameters<DatabaseSync["aggregate"]>[1]);

  function createTable(table: string, columns: Field[]) {
    const definitions = columns.map(({ name, type }) => {
      const sqlType = type === "int32" ? "INTEGER" : type === "float64" ? "REAL" : type === "boolean" ? "BOOLEAN" : "TEXT";
      const key = name === "record_id" && (table === "calls" || table === "errors");
      return `${quote(name)} ${sqlType}${key ? " PRIMARY KEY" : ""}`;
    });
    db.exec(`CREATE TABLE camelrun.${quote(table)} (${definitions.join(", ")})`);
  }
  for (const [table, columns] of tables) createTable(table, columns);

  function ingest(table: string, records: readonly Row[]) {
    const columns = tables.get(table)!;
    const names = columns.map(({ name }) => quote(name)).join(", ");
    const params = columns.map(() => "?").join(", ");
    const insert = db.prepare(`INSERT OR IGNORE INTO camelrun.${quote(table)} (${names}) VALUES (${params})`);
    for (const row of records) insert.run(...columns.map(({ name }) => bind(row[name])));
  }

  function ingestOptional(table: OptionalTable, records: readonly Row[], columns?: Field[]) {
    if (!tables.has(table)) {
      const schema = columns ?? tables.get("runs")!;
      createTable(table, schema);
      tables.set(table, schema);
    }
    ingest(table, records);
  }

  function execute(query: string) {
    const statement = db.prepare(query);
    const rows: Row[] = statement.all();
    const schema = statement.columns().map(({ name, table, column }) => {
      const field = tables.get(table ?? "")?.find((f) => f.name === column);
      const type = field?.type ?? (typeof rows[0]?.[name] === "number" ? "float64" : "string");
      for (const row of rows) {
        if (row[name] == null) continue;
        if (type === "boolean") row[name] = Boolean(row[name]);
        if (type === "list") row[name] = JSON.parse(String(row[name]));
      }
      return { name, type };
    });
    return { schema, rows };
  }

  const server = createServer(async (req, res) => {
    function reply(status: number, result: unknown, errors: Row[] = []) {
      const body = JSON.stringify({ success: status === 200, result, errors, messages: [] });
      res.writeHead(status, { "content-type": "application/json" }).end(body);
    }
    const route = /^\/api\/v1\/accounts\/([^/]+)\/(?:basin|r2)-sql\/query\/([^/]+)$/.exec(req.url ?? "");
    if (req.method !== "POST" || !route) return reply(404, null);
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || "{}");
      const query = body?.query;
      if (typeof query === "string") recordedQueries.push(query);
      if (failMode === "unauthorized" || req.headers.authorization !== `Bearer ${token}`) {
        return reply(403, null, [{ code: 80013, message: "Unauthorized." }]);
      }
      if (failMode === "unavailable") return reply(503, null, [{ code: 500, message: "Service unavailable" }]);
      if (`${route[1]}_${route[2]}` !== warehouse || (body?.warehouse != null && body.warehouse !== warehouse)) {
        throw new Error("Unknown warehouse");
      }
      if (typeof query !== "string" || !/^\s*(select|with)\b/i.test(query)) throw new Error("Expected a SELECT query");
      const { schema, rows } = execute(query);
      const bytes = Buffer.byteLength(JSON.stringify(rows));
      reply(200, { schema, rows, metrics: { bytes_scanned: bytes, files_scanned: 1, rows_read: rows.length, duration_ms: 1 } });
    } catch (error) {
      reply(400, null, [{ code: 4000, message: error instanceof Error ? error.message : "Invalid query" }]);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Basin SQL stand-in port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    warehouse,
    recordedQueries,
    setFailMode(mode: FailMode) { failMode = mode; },
    ingestRuns: (records: readonly Row[]) => ingest("runs", records),
    ingestCalls: (records: readonly Row[]) => ingest("calls", records),
    ingestErrors: (records: readonly Row[]) => ingest("errors", records),
    ingestOptional,
    getRuns: () => execute("SELECT * FROM camelrun.runs").rows,
    getCalls: () => execute("SELECT * FROM camelrun.calls").rows,
    getErrors: () => execute("SELECT * FROM camelrun.errors").rows,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      db.close();
    },
  };
}
