import { openSecretBound, resealSecret, resealSecretBound, sealSecretBound, sealingSecret, vaultKeyId, vaultKeys, type ResealResult, type VaultEnv, type VaultKeys } from "../crypto.ts";
import { ApiError } from "../types.ts";
import { apiError } from "./reliable.ts";
import { resealToolHeader } from "./tool-header-seal.ts";
import { fieldsOf, headerStateUpdate, vaultSites, type VaultField, type SiteRow, type VaultNamespace } from "./vault-reseal-sites.ts";

export interface ResealInput { dryRun?: boolean; cursor?: string; limit?: number }
export interface StepReport {
  done: boolean; cursor?: string; sealingKey: string; values: Record<string, number>;
  resealed: number; wouldReseal: number; failed: number; failures: Array<{site: string; reason: string}>;
  found: Record<string, Record<string, number>>;
}

type Phase = "known" | "console" | "scan" | "kv";
interface Position { phase: Phase; site: string; after?: string; partial?: string; skip?: number }
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
async function position(keys: VaultKeys, aad: string, cursor?: string): Promise<Position> {
  if (!cursor) return { phase: "known", site: "" };
  try {
    const p = JSON.parse(await openSecretBound(cursor, keys, aad)) as Position;
    if (["known", "console", "scan", "kv"].includes(p.phase) && typeof p.site === "string" &&
      (p.after === undefined || typeof p.after === "string") && (p.partial === undefined || typeof p.partial === "string") &&
      (p.skip === undefined || Number.isSafeInteger(p.skip) && p.skip >= 0)) return p;
  } catch { /* Report only the error category. */ }
  throw apiError("invalid_request", "Invalid vault reseal cursor");
}

function count(hist: Record<string, number>, key: string) { hist[key] = (hist[key] ?? 0) + 1; }

function failure(r: StepReport, site: string, error: unknown) {
  const reason = error instanceof ApiError && ["vault_key_missing", "tool_header_key_unknown"].includes(error.code)
    ? "key_missing" : "unopenable";
  count(r.values, reason);
  r.failed++;
  if (r.failures.length < 20) r.failures.push({ site, reason });
}

// Match the entire header first so its inner b1 never counts a second time. GCM includes a 16-byte tag.
const formatPattern = /(?<![\w.-])(?:crsh1\.(vs\d{1,4}|[a-f0-9]{16})\.b1|([vb]2)\.([a-f0-9]{16})|([vb]1))\.[\w-]{16}\.[\w-]{22,}(?![\w-])/g;
function scanText(r: StepReport, site: string, text: string) {
  for (const match of text.matchAll(formatPattern)) {
    const format = match[1] ? "crsh1:" + match[1] : match[2] ? match[2] + ":" + match[3] : match[4]!;
    count(r.found[site] ??= {}, format);
  }
}

function scanKv(r: StepReport, key: string, value: unknown) {
  // Only public, static prefixes enter the report. A legacy or customer-selected key can contain an identifier.
  const prefix = key.split(":")[0]!;
  const site = "kv:" + (["console_session_key", "account_sessions_not_before", "instance", "step", "oauth", "charge"].includes(prefix) ? prefix : "other");
  const pending = [value, key];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string") scanText(r, site, item);
    else if (item && typeof item === "object" && !seen.has(item) && !ArrayBuffer.isView(item) && !(item instanceof ArrayBuffer)) {
      seen.add(item);
      const entries = item instanceof Map || item instanceof Set ? item.entries() : Object.entries(item);
      for (const [k, v] of entries) pending.push(k, v);
    }
  }
}

type Info = { name: string; type: string; pk: number };
type Table = { name: string; sql: string };

export async function vaultResealStep(storage: DurableObjectStorage, env: VaultEnv, ns: VaultNamespace, input: ResealInput, invalidate?: (table: string) => void): Promise<StepReport> {
  const keys = vaultKeys(env);
  let budget = input.limit ?? 64;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 1000) throw apiError("invalid_request", "limit must be an integer from 1 to 1000");
  const r: StepReport = { done: false, sealingKey: await vaultKeyId(sealingSecret(keys)), values: {}, failed: 0, failures: [], resealed: 0, wouldReseal: 0, found: {} };
  const sql = storage.sql;
  const tables = sql.exec<Table>("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' ORDER BY name").toArray();
  const schemas = new Map<string, Info[]>();
  function columns(name: string) {
    if (!schemas.has(name)) schemas.set(name, sql.exec<Info>(`PRAGMA table_info(${quote(name)})`).toArray());
    return schemas.get(name)!;
  }
  const tenant = ns === "TenantDO" && tables.some(t => t.name === "tenant_profile")
    ? String(sql.exec("SELECT tenant_id FROM tenant_profile WHERE id=1").toArray()[0]?.tenant_id ?? "") : "";
  const cursorAad = "camelrun-vault-reseal-cursor-v1\u0000" + ns;
  let p = await position(keys, cursorAad, input.cursor);
  function advance(site: string) { p = { phase: p.phase, site }; }

  async function rotate(field: VaultField): Promise<ResealResult> {
    if (field.header !== undefined) return resealToolHeader(env, field.tenant!, field.header, field.old);
    return field.aad === undefined ? resealSecret(field.old, keys) : resealSecretBound(field.old, keys, field.aad);
  }

  async function known(table: Table, col: string) {
    const site = table.name + "." + col;
    const infos = columns(table.name);
    const meta = infos.filter(c => c.pk > 0).map(c => c.name);
    const select = [...new Set([col, ...meta])].map(quote).join(",");
    const source = quote(table.name);
    const row = sql.exec<SiteRow>(`SELECT CAST(rowid AS TEXT) AS rid, ${select} FROM ${source} WHERE rowid > CAST(? AS INTEGER)
      ORDER BY rowid LIMIT 1`, p.after ?? "-9223372036854775808").toArray()[0];
    if (!row) return true;
    const rid = String(row.rid);
    let skip = p.partial === rid ? p.skip ?? 0 : 0;
    budget--;
    if (typeof row[col] === "string" && row[col]) {
      try {
        const fields = fieldsOf(table.name, col, row, tenant).fields;
        const n = Math.min(fields.length, skip + budget + 1);
        const changed: Array<{ field: VaultField; result: ResealResult }> = [];
        for (let i = skip; i < n; i++) {
          if (i > skip) budget--;
          const field = fields[i]!;
          try {
            const result = await rotate(field);
            count(r.values, result.keyId);
            if (result.changed) {
              r.wouldReseal++;
              if (table.name === "pi_tasks") {
                // Pi pins task records until settlement. A SQLite write cannot update its resident checkpoint.
                r.failed++;
                if (r.failures.length < 20) r.failures.push({ site, reason: "pi_checkpoint_update_unavailable" });
              } else if (!input.dryRun) changed.push({ field, result });
            }
          } catch (err) { failure(r, site, err); }
        }
        if (changed.length) storage.transactionSync(() => {
          const where = ["rowid=CAST(? AS INTEGER)", ...meta.map(k => quote(k) + " IS ?")].join(" AND ");
          const identity = [rid, ...meta.map(k => row[k]!)];
          const live = sql.exec<SiteRow>(`SELECT ${select} FROM ${source} WHERE ${where}`, ...identity).toArray()[0];
          if (!live || typeof live[col] !== "string" || !live[col]) return;
          const current = fieldsOf(table.name, col, live, tenant);
          const byPath = new Map(current.fields.map(f => [JSON.stringify(f.path), f]));
          let updates = 0;
          for (const { field, result } of changed) {
            const latest = byPath.get(JSON.stringify(field.path));
            if (latest?.old !== field.old || latest.aad !== field.aad || latest.tenant !== field.tenant) continue;
            latest.replace(result.value);
            updates++;
          }
          if (!updates) return;
          const encoded = current.encode();
          const state = headerStateUpdate(col, encoded, infos.some(c => c.name === "headers_sealed_by"));
          const affected = sql.exec(`UPDATE ${source} SET ${quote(col)}=?${state === null ? "" : ",headers_sealed_by=?"} WHERE ${where} AND ${quote(col)}=?`,
            encoded, ...(state === null ? [] : [state]), ...identity, live[col]).rowsWritten;
          if (affected) {
            r.resealed += updates;
            invalidate?.(table.name);
          }
        });
        skip = n;
        if (skip < fields.length) { p.partial = rid; p.skip = skip; return false; }
      } catch (err) { failure(r, site, err); }
    }
    p.after = rid;
    delete p.partial;
    delete p.skip;
    return false;
  }

  const knownSites = tables.flatMap(table => (vaultSites[ns][table.name] ?? [])
    .filter(col => columns(table.name).some(info => info.name === col)).map(col => ({ table, col, name: table.name + "." + col })))
    .sort((a, b) => a.name < b.name ? -1 : 1);

  while (budget > 0 && !r.done) {
    if (p.phase === "known") {
      const site = knownSites.find(s => s.name >= p.site);
      if (!site) { p = { phase: "console", site: "" }; continue; }
      if (site.name !== p.site) advance(site.name);
      if (await known(site.table, site.col)) advance(site.name + "\u0000");
    } else if (p.phase === "console") {
      if (ns === "TenantDO") {
        const name = "console_session_key";
        const old = storage.kv.get<{ sealed: string }>(name)?.sealed;
        if (old) {
          try {
            const result = await resealSecret(old, keys);
            count(r.values, result.keyId);
            if (result.changed) {
              r.wouldReseal++;
              if (!input.dryRun) storage.transactionSync(() => {
                const current = storage.kv.get<{ sealed: string }>(name);
                if (current?.sealed === old) { storage.kv.put(name, { ...current, sealed: result.value }); r.resealed++; }
              });
            }
          } catch (err) { failure(r, "kv:console_session_key.sealed", err); }
        }
      }
      budget--;
      p = { phase: "scan", site: "" };
    } else if (p.phase === "scan") {
      const table = tables.find(t => t.name >= p.site);
      if (!table) { p = { phase: "kv", site: "" }; continue; }
      if (table.name !== p.site) advance(table.name);
      const infos = columns(table.name);
      const cols = infos.filter(c => /TEXT|CHAR|CLOB/i.test(c.type));
      if (!cols.length) { advance(table.name + "\u0000"); continue; }
      // WITHOUT ROWID user tables here have a single TEXT primary key. FTS5 shadow tables with composite
      // primary keys have no TEXT columns. The source content of the FTS indexes is scanned in its user table.
      const withoutRowid = /WITHOUT\s+ROWID/i.test(table.sql);
      const id = withoutRowid ? quote(infos.find(c => c.pk === 1)!.name) : "rowid";
      const projection = cols.map(({ name }) => {
        const c = quote(name);
        return `CASE WHEN ${c} GLOB '*[vb][12].*' OR ${c} GLOB '*crsh1.*' THEN ${c} END AS ${c}`;
      });
      // Keep the SQL read bounded even for tables where no rows match the prefilter.
      const size = Math.min(budget, 8);
      const where = p.after === undefined ? "" : `WHERE ${id} > ${withoutRowid ? "?" : "CAST(? AS INTEGER)"}`;
      const rows = sql.exec<SiteRow>(`SELECT CAST(${id} AS TEXT) AS _position, ${projection.join(",")} FROM ${quote(table.name)} ${where} ORDER BY ${id} LIMIT ?`,
        ...(p.after === undefined ? [] : [p.after]), size).toArray();
      for (const row of rows) for (const { name } of cols) {
        if (typeof row[name] === "string") scanText(r, table.name + "." + name, row[name]);
      }
      budget -= Math.max(1, rows.length);
      if (rows.length < size) advance(table.name + "\u0000");
      else p.after = String(rows.at(-1)!._position);
    } else {
      const rows = storage.kv.list({ startAfter: p.after, limit: budget });
      for (const [key, value] of rows) {
        scanKv(r, key, value);
        p.after = key;
        budget--;
      }
      r.done = budget > 0;
    }
  }
  // A resumable KV or WITHOUT ROWID position can contain a customer-selected key.
  if (!r.done) r.cursor = await sealSecretBound(JSON.stringify(p), keys, cursorAad);
  return r;
}
