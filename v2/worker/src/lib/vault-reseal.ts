import { openingKeyId, openSecretBound, resealSecret, resealSecretBound, sealSecretBound, sealingSecret, vaultKeyId, vaultKeys, type ResealResult, type VaultEnv, type VaultKeys } from "../crypto.ts";
import { ApiError } from "../types.ts";
import { apiError } from "./reliable.ts";
import { resealToolHeader } from "./tool-header-seal.ts";
import { MalformedVaultRow, fieldsOf, headerStateUpdate, vaultSites, type VaultField, type SiteRow, type VaultNamespace } from "./vault-reseal-sites.ts";

export interface ResealInput { dryRun?: boolean; expectSealing?: string; cursor?: string; limit?: number; scan?: boolean; scanRows?: number }
export interface StepReport {
  done: boolean; cursor?: string; sealingKey: string; values: Record<string, number>;
  resealed: number; wouldReseal: number; failed: number; failures: Array<{site: string; reason: string}>;
  waiting: number; waitingUntil: number | null; unopenable: number;
  found: Formats; unopenableFormats: Formats;
}

type Formats = Record<string, Record<string, number>>;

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

function failure(r: StepReport, site: string, error: unknown, sealed?: string) {
  let reason = "unopenable";
  if (error instanceof SyntaxError || error instanceof MalformedVaultRow) reason = "malformed";
  else if (site !== "pi_tasks.record" && error instanceof ApiError && ["vault_key_missing", "tool_header_key_unknown"].includes(error.code)) reason = "key_missing";
  if (reason === "unopenable") {
    r.unopenable++;
    // Verify can discount the same known field in the format scan when an operator accepts a baseline.
    if (sealed && site !== "pi_tasks.record") {
      const location = site.startsWith("kv:") ? site.replace(/\.sealed$/, "") : site;
      scanText(r.unopenableFormats, location, sealed, true);
    }
  }
  r.failed++;
  if (r.failures.length < 20) r.failures.push({ site, reason });
}

// Match the entire header first so its inner b1 never counts a second time. GCM includes a 16-byte tag.
const formatPattern = /(?<![\w.-])(?:crsh1\.(vs\d{1,4}|[a-f0-9]{16})\.b1|([vb]2)\.([a-f0-9]{16})|([vb]1))\.[\w-]{16}\.[\w-]{22,}(?![\w-])/g;
function scanText(found: Formats, site: string, text: string, wholeField = false) {
  for (const match of text.matchAll(formatPattern)) {
    if (wholeField && match[0] !== text) continue;
    const format = match[1] ? "crsh1:" + match[1] : match[2] ? match[2] + ":" + match[3] : match[4]!;
    count(found[site] ??= {}, format);
  }
}

function scanKv(r: StepReport, key: string, value: unknown) {
  // Only public, static prefixes enter the report. A legacy or customer-selected key can contain an identifier.
  const prefix = key.split(":")[0]!;
  const site = "kv:" + (["console_session_key", "context_oauth", "account_sessions_not_before", "instance", "step", "oauth", "charge"].includes(prefix) ? prefix : "other");
  const pending = [value, key];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string") scanText(r.found, site, item);
    else if (item && typeof item === "object" && !seen.has(item) && !ArrayBuffer.isView(item) && !(item instanceof ArrayBuffer)) {
      seen.add(item);
      const entries = item instanceof Map || item instanceof Set ? item.entries() : Object.entries(item);
      for (const [k, v] of entries) pending.push(k, v);
    }
  }
}

type Info = { name: string; type: string; pk: number };
type Table = { name: string; sql: string };

// AgentDO stores messages and transcripts in pi_entries. Its derived history index uses contentless FTS5.
const excludedAgentTables = new Set([
  "pi_tasks", // The known-site pass checks live checkpoints against the key ring.
  "pi_entries", // Conversation messages, including tool calls and results.
  "messages", // Transcript rows left by the pre-pi AgentDO.
  "compactions", // Summaries of those legacy transcript rows.
  "pi_conversations", // Pi conversation records and ownership links.
  "pi_submissions", // Submitted conversation input.
  "pi_documents", // Pi document identities and scopes.
  "pi_document_revisions", // Document snapshots and deltas.
  "pi_entry_meta", // Run and repository metadata for transcript entries.
  "events", // Run event stream, including conversation deltas.
  "camelrun_history_turns", // Search metadata for indexed turns.
  "camelrun_history_state", // Index progress for those turns.
  "camelrun_history_fts", // Contentless full-text index of the transcript.
  "camelrun_history_fts_config", // FTS index configuration.
  "camelrun_history_fts_data", // FTS index blocks.
  "camelrun_history_fts_idx", // FTS term index.
  "camelrun_history_fts_docsize", // Token counts for indexed turns.
]);

export async function vaultResealStep(storage: DurableObjectStorage, env: VaultEnv, ns: VaultNamespace, input: ResealInput, invalidate?: (table: string) => void): Promise<StepReport> {
  const keys = vaultKeys(env);
  let budget = input.limit ?? 64;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 1000) throw apiError("invalid_request", "limit must be an integer from 1 to 1000");
  let scanBudget = input.scanRows ?? 2000;
  if (!Number.isSafeInteger(scanBudget) || scanBudget < 1 || scanBudget > 10000) throw apiError("invalid_request", "scanRows must be an integer from 1 to 10000");
  const sealingKey = await vaultKeyId(sealingSecret(keys));
  if (!input.dryRun && input.expectSealing === undefined) throw apiError("invalid_request", "A vault reseal step that writes needs expectSealing");
  if (input.expectSealing !== undefined && input.expectSealing !== sealingKey) {
    const expected = /^[a-f0-9]{16}$/.test(input.expectSealing) ? input.expectSealing : "the supplied key id";
    throw apiError("vault_sealing_key_mismatch", `This object seals with vault key ${sealingKey}, not ${expected}. Nothing was written.`);
  }
  const r: StepReport = { done: false, sealingKey, values: {}, failed: 0, failures: [], resealed: 0, wouldReseal: 0, waiting: 0, waitingUntil: null, unopenable: 0, found: {}, unopenableFormats: {} };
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
    const after = p.after ?? "-9223372036854775808";
    // The status index lets each seek skip settled tasks without fetching their records.
    const parked = table.name === "pi_tasks" && infos.some(c => c.name === "status");
    const seek = (status: string) => `SELECT MIN(rowid) FROM ${source} WHERE status='${status}' AND rowid > CAST(? AS INTEGER)`;
    const predicate = parked ? `rowid IN ((${seek("sleeping")}), (${seek("waiting")}))` : "rowid > CAST(? AS INTEGER)";
    const row = sql.exec<SiteRow>(`SELECT CAST(rowid AS TEXT) AS rid, ${select} FROM ${source} WHERE ${predicate}
      ORDER BY rowid LIMIT 1`, ...(parked ? [after, after] : [after])).toArray()[0];
    if (!row) return true;
    const rid = String(row.rid);
    let skip = p.partial === rid ? p.skip ?? 0 : 0;
    budget--;
    if (typeof row[col] === "string") {
      try {
        const { fields, waitingUntil } = fieldsOf(table.name, col, row, tenant);
        const n = Math.min(fields.length, skip + budget + 1);
        const changed: Array<{ field: VaultField; result: ResealResult }> = [];
        for (let i = skip; i < n; i++) {
          if (i > skip) budget--;
          const field = fields[i]!;
          try {
            if (table.name === "pi_tasks") {
              // Pi keeps parked task records resident. Only the task can advance its checkpoint.
              const keyId = await openingKeyId(field.old, keys);
              count(r.values, keyId);
              if (keyId !== r.sealingKey) {
                r.waiting++;
                if (waitingUntil !== null) r.waitingUntil = Math.max(r.waitingUntil ?? 0, waitingUntil);
              }
              continue;
            }
            const result = await rotate(field);
            count(r.values, result.keyId);
            if (result.changed) {
              r.wouldReseal++;
              if (!input.dryRun) changed.push({ field, result });
            }
          } catch (err) { failure(r, site, err, input.scan ? field.old : undefined); }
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
      } catch (err) {
        if (!(err instanceof SyntaxError || err instanceof MalformedVaultRow)) throw err;
        failure(r, site, err);
      }
    }
    p.after = rid;
    delete p.partial;
    delete p.skip;
    return false;
  }

  const knownSites = tables.flatMap(table => (vaultSites[ns][table.name] ?? [])
    .filter(col => columns(table.name).some(info => info.name === col)).map(col => ({ table, col, name: table.name + "." + col })))
    .sort((a, b) => a.name < b.name ? -1 : 1);

  const scanTables = ns === "AgentDO" ? tables.filter(t => !excludedAgentTables.has(t.name)) : tables;
  while (!r.done) {
    if (p.phase === "scan" || p.phase === "kv") {
      if (!input.scan) { r.done = true; break; }
      if (scanBudget === 0) break;
    } else if (budget === 0) break;
    if (p.phase === "known") {
      const site = knownSites.find(s => s.name >= p.site);
      if (!site) { p = { phase: "console", site: "" }; continue; }
      if (site.name !== p.site) advance(site.name);
      if (await known(site.table, site.col)) advance(site.name + "\u0000");
    } else if (p.phase === "console") {
      if (ns === "TenantDO") for (const name of ["console_session_key", "context_oauth",
        ...Array.from(storage.kv.list({ prefix: "context_revoke:" }), ([key]) => key)]) {
        const old = storage.kv.get<{ sealed: string }>(name)?.sealed;
        if (old) {
          let result: ResealResult | undefined;
          try { result = await resealSecret(old, keys); }
          catch (err) { failure(r, `kv:${name.startsWith("context_revoke:") ? "other" : name}.sealed`, err, input.scan ? old : undefined); }
          if (result) {
            count(r.values, result.keyId);
            if (result.changed) {
              r.wouldReseal++;
              if (!input.dryRun) storage.transactionSync(() => {
                const current = storage.kv.get<{ sealed: string }>(name);
                if (current?.sealed === old) { storage.kv.put(name, { ...current, sealed: result.value }); r.resealed++; }
              });
            }
          }
        }
      }
      budget--;
      p = { phase: "scan", site: "" };
    } else if (p.phase === "scan") {
      const table = scanTables.find(t => t.name >= p.site);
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
      const size = Math.min(scanBudget, 500);
      const where = p.after === undefined ? "" : `WHERE ${id} > ${withoutRowid ? "?" : "CAST(? AS INTEGER)"}`;
      const rows = sql.exec<SiteRow>(`SELECT CAST(${id} AS TEXT) AS _position, ${projection.join(",")} FROM ${quote(table.name)} ${where} ORDER BY ${id} LIMIT ?`,
        ...(p.after === undefined ? [] : [p.after]), size);
      let read = 0;
      for (const row of rows) {
        for (const { name } of cols) {
          if (typeof row[name] === "string") scanText(r.found, table.name + "." + name, row[name]);
        }
        p.after = String(row._position);
        read++;
      }
      scanBudget -= read;
      if (read < size) advance(table.name + "\u0000");
    } else {
      const size = Math.min(scanBudget, 500);
      const rows = storage.kv.list({ startAfter: p.after, limit: size });
      let read = 0;
      for (const [key, value] of rows) {
        read++;
        scanKv(r, key, value);
        p.after = key;
      }
      scanBudget -= read;
      r.done = read < size;
    }
  }
  // A resumable KV or WITHOUT ROWID position can contain a customer-selected key.
  if (!r.done) r.cursor = await sealSecretBound(JSON.stringify(p), keys, cursorAad);
  return r;
}
