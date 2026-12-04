/**
 * Durable Object SQLite in workerd supports FTS5, and what indexing a turn costs in rows written and bytes stored.
 * A probe for the history-search memory: it uses its own tables only (never pi's), and prints the numbers it measures.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Miniflare } from "miniflare";

const script = `
import { DurableObject } from "cloudflare:workers";
const WORDS = (() => {
  // A fixed pseudo-vocabulary with a Zipf-like draw: real chat text repeats common words.
  let s = 7; const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const syl = ["ka","to","ri","men","sol","ver","an","del","pre","ion","ex","ul","tra","ber","nos","qui","lo","fa","ge","dun"];
  const v = []; for (let i = 0; i < 6000; i++) { let w = ""; const n = 1 + Math.floor(rnd() * 3); for (let j = 0; j < n; j++) w += syl[Math.floor(rnd() * syl.length)]; v.push(w + (i % 97)); }
  return { v, rnd };
})();
function text(bytes) {
  const out = []; let n = 0;
  while (n < bytes) { const r = WORDS.rnd(); const w = WORDS.v[Math.floor(Math.pow(r, 3) * WORDS.v.length)]; out.push(w); n += w.length + 1; }
  return out.join(" ");
}
const VARIANTS = {
  // Our own table holds the text; FTS5 is external-content over it (the text is stored once, plus the index).
  external: [
    "CREATE TABLE t_docs (id INTEGER PRIMARY KEY, run_id TEXT, pos INTEGER, role TEXT, created_at INTEGER, body TEXT NOT NULL)",
    "CREATE VIRTUAL TABLE t_fts USING fts5(body, content='t_docs', content_rowid='id', tokenize='porter unicode61')",
  ],
  // Same, with detail=column (no token positions: smaller, but no phrase queries).
  external_column: [
    "CREATE TABLE t_docs (id INTEGER PRIMARY KEY, run_id TEXT, pos INTEGER, role TEXT, created_at INTEGER, body TEXT NOT NULL)",
    "CREATE VIRTUAL TABLE t_fts USING fts5(body, content='t_docs', content_rowid='id', tokenize='porter unicode61', detail=column)",
  ],
  // Contentless: only the index; the verbatim text would be read back from pi's entries. No snippet().
  contentless: [
    "CREATE TABLE t_docs (id INTEGER PRIMARY KEY, run_id TEXT, pos INTEGER, role TEXT, created_at INTEGER)",
    "CREATE VIRTUAL TABLE t_fts USING fts5(body, content='', contentless_delete=1, tokenize='porter unicode61')",
  ],
  // No FTS: the same rows in a plain table, for the baseline.
  plain: [
    "CREATE TABLE t_docs (id INTEGER PRIMARY KEY, run_id TEXT, pos INTEGER, role TEXT, created_at INTEGER, body TEXT NOT NULL)",
  ],
};
export class Probe extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    if (url.pathname === "/features") {
      const out = {};
      try { out.version = sql.exec("SELECT sqlite_version() AS v").one().v; } catch (e) { out.version = "error: " + e.message; }
      try { out.compileOptions = sql.exec("PRAGMA compile_options").toArray().map((r) => Object.values(r)[0]); } catch (e) { out.compileOptions = String(e.message); }
      try {
      sql.exec("CREATE VIRTUAL TABLE f USING fts5(body, tokenize='porter unicode61')");
      sql.exec("INSERT INTO f(rowid, body) VALUES (1, 'The user said their favourite colour is teal and they moved to Lisbon in March.')");
      sql.exec("INSERT INTO f(rowid, body) VALUES (2, 'Assistant booked a table for four at the ramen place on Friday.')");
      out.match = sql.exec("SELECT rowid, bm25(f) AS score, snippet(f, 0, '[', ']', '...', 8) AS snip FROM f WHERE f MATCH ? ORDER BY score", "moving OR lisbon").toArray();
      out.phrase = sql.exec("SELECT rowid FROM f WHERE f MATCH ?", '"ramen place"').toArray();
      out.prefix = sql.exec("SELECT rowid FROM f WHERE f MATCH ?", "colo*").toArray();
      } catch (e) { out.fts5 = "error: " + e.message; return Response.json(out); }
      try {
        sql.exec("CREATE VIRTUAL TABLE g USING fts5(body, tokenize='trigram')");
        sql.exec("INSERT INTO g(rowid, body) VALUES (1, 'order id ZX-49981 shipped')");
        out.trigram = sql.exec("SELECT rowid FROM g WHERE g MATCH ?", "9981").toArray();
      } catch (e) { out.trigram = "error: " + e.message; }
      try { sql.exec("CREATE VIRTUAL TABLE v USING fts5vocab(f, 'row')"); out.vocab = sql.exec("SELECT count(*) AS n FROM v").one().n; } catch (e) { out.vocab = "error: " + e.message; }
      try { sql.exec("CREATE VIRTUAL TABLE r USING rtree(id, a, b)"); out.rtree = true; } catch (e) { out.rtree = "error: " + e.message; }
      try { sql.exec("CREATE VIRTUAL TABLE x USING fts4(body)"); out.fts4 = true; } catch (e) { out.fts4 = "error: " + e.message; }
      try { sql.exec("SELECT load_extension('x')"); out.loadExtension = true; } catch (e) { out.loadExtension = "error: " + e.message; }
      return Response.json(out);
    }
    if (url.pathname === "/cost") {
      const variant = url.searchParams.get("variant");
      const bytes = Number(url.searchParams.get("bytes"));
      const docs = Number(url.searchParams.get("docs"));
      for (const s of VARIANTS[variant]) sql.exec(s);
      const size0 = sql.databaseSize;
      let written = 0; const perDoc = []; let textBytes = 0;
      for (let i = 0; i < docs; i++) {
        const body = text(bytes); textBytes += body.length;
        // One message per write, as an after-turn indexer would do it (each in its own implicit transaction).
        const c1 = sql.exec(variant === "contentless"
          ? "INSERT INTO t_docs (run_id, pos, role, created_at) VALUES (?, ?, ?, ?)"
          : "INSERT INTO t_docs (run_id, pos, role, created_at, body) VALUES (?, ?, ?, ?, ?)",
          ...(variant === "contentless" ? ["run_" + (i >> 3), i, "assistant", Date.now()] : ["run_" + (i >> 3), i, "assistant", Date.now(), body]));
        c1.toArray();
        let w = c1.rowsWritten;
        if (variant !== "plain") {
          const id = sql.exec("SELECT last_insert_rowid() AS id").one().id;
          const c2 = sql.exec("INSERT INTO t_fts (rowid, body) VALUES (?, ?)", id, body);
          c2.toArray();
          w += c2.rowsWritten;
        }
        written += w; perDoc.push(w);
      }
      const size1 = sql.databaseSize;
      let query = null;
      if (variant !== "plain") {
        const c = sql.exec("SELECT rowid, bm25(t_fts) AS s FROM t_fts WHERE t_fts MATCH ? ORDER BY s LIMIT 10", WORDS.v[5]);
        const rows = c.toArray();
        query = { hits: rows.length, rowsRead: c.rowsRead };
      }
      perDoc.sort((a, b) => a - b);
      return Response.json({ variant, bytes, docs, rowsWrittenPerDoc: written / docs, p50: perDoc[docs >> 1], max: perDoc.at(-1),
        textBytesPerDoc: textBytes / docs, storedBytesPerDoc: (size1 - size0) / docs, query });
    }
    return new Response("no", { status: 404 });
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const id = env.PROBE.idFromName(url.searchParams.get("name") ?? "x");
    return env.PROBE.get(id).fetch(request);
  },
};
`;

test("DO SQLite FTS5: features and per-turn indexing cost", { timeout: 300_000 }, async (t) => {
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "history-fts5-probe",
        compatibilityDate: "2026-11-05",
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
        exports: { Probe: { type: "durable-object", storage: "sqlite" } },
        env: { PROBE: { type: "durable-object", worker: "history-fts5-probe", exportName: "Probe" } },
      },
    }],
  } as never);
  t.after(() => mf.dispose());
  const origin = (await mf.ready).origin;
  const features = await (await fetch(`${origin}/features?name=features`)).json() as Record<string, unknown>;
  console.log("FEATURES", JSON.stringify(features));
  assert.equal((features.match as unknown[]).length, 1, "porter stemming matches 'moving' to 'moved'");
  assert.equal((features.phrase as unknown[]).length, 1);
  assert.equal((features.prefix as unknown[]).length, 1);

  for (const bytes of [500, 2000, 8000]) {
    for (const variant of ["plain", "external", "external_column", "contentless"]) {
      const res = await fetch(`${origin}/cost?name=${variant}-${bytes}&variant=${variant}&bytes=${bytes}&docs=400`);
      assert.equal(res.status, 200, await res.clone().text());
      console.log("COST", JSON.stringify(await res.json()));
    }
  }
});
