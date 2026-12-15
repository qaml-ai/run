import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { evaluateToolCallEvidence, type ToolCallGoalMatcher } from "../lib/goal-matcher.ts";
import type { Agent } from "./context.ts";

type Call = { id: string; name: string; ok: boolean; args?: unknown; outputText?: string };
type Block = { type: string; id: string; arguments?: unknown; text?: string };
type Entry = {
  kind: string; data?: { runId?: string };
  model?: { role: string; toolCallId: string; isError?: boolean; content?: Block[] }[];
};

function parse<T>(json: string): T | undefined {
  try { return JSON.parse(json); } catch { return; }
}

// Only slugs leave the AgentDO. Read at most one bounded slice of the root transcript.
export async function evaluateToolGoals(t: Agent, runId: string,
  specs: Array<{ slug: string; matcher: ToolCallGoalMatcher }>): Promise<{ matchedSlugs: string[] }> {
  t.ensureSql();
  const empty = { matchedSlugs: [] };
  if (!specs.length) return empty;
  const sql = t.ctx.storage.sql;
  const row = sql.exec<{ tool_calls_json: string; baseline_entry_id: number | null }>(
    "SELECT tool_calls_json, baseline_entry_id FROM runs WHERE id = ?1 LIMIT 1", runId).toArray()[0];
  if (!row) return empty;
  const names = new Set(specs.map(s => s.matcher.tool));
  const calls = parse<Call[]>(row.tool_calls_json);
  const wanted = new Map<string, Call>();
  if (Array.isArray(calls)) for (const c of calls) {
    if (c?.ok === true && names.has(c.name) && typeof c.id === "string") {
      wanted.set(c.id, { id: c.id, name: c.name, ok: true });
      if (wanted.size === 64) break;
    }
  }
  if (!wanted.size) return empty;
  const evidence = [...wanted.values()];
  const tables = new Set(sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'
    AND name IN ('codemode_nested_calls', 'pi_entries', 'pi_entry_meta')`).toArray().map(r => r.name));
  if (tables.has("codemode_nested_calls")) {
    type Nested = { call_id: string; name: string; args_json: string; output_text: string | null; is_error: number };
    for (const r of sql.exec<Nested>(`SELECT call_id, name, args_json, output_text, is_error FROM codemode_nested_calls
      WHERE call_id IN (SELECT value FROM json_each(?1))`, JSON.stringify([...wanted.keys()]))) {
      const call = wanted.get(r.call_id)!;
      if (r.is_error !== 0 || r.name !== call.name) continue;
      call.args = parse(r.args_json);
      call.outputText = r.output_text?.slice(0, 65_536);
      wanted.delete(r.call_id);
    }
  }
  if (wanted.size && tables.has("pi_entries")) {
    const minEntry = row.baseline_entry_id !== null ? null : (tables.has("pi_entry_meta") ?
      sql.exec<{ id: number | null }>("SELECT MIN(entry_id) AS id FROM pi_entry_meta WHERE run_id = ?", runId).one().id : null);
    const start = row.baseline_entry_id ?? (minEntry !== null ? minEntry - 1 : 0);
    let sawThisRun = row.baseline_entry_id !== null;
    // Query Pi's numeric root conversation and persisted pi.tool-result entries.
    for (const r of sql.exec<{ record: string }>(`SELECT id, record FROM pi_entries WHERE conversation_id = ?2
      AND id > ?1 ORDER BY id ASC LIMIT 256`, start, ROOT_CONVERSATION_ID)) {
      const entry = parse<Entry>(r.record);
      if (!entry) continue;
      if (entry.kind === "camelrun.user") {
        if (entry.data?.runId === runId) sawThisRun = true;
        else if (sawThisRun && typeof entry.data?.runId === "string" && entry.data.runId !== runId) break;
      }
      const msg = entry.model?.[0];
      if (!Array.isArray(msg?.content)) continue;
      if (entry.kind === "pi.assistant") {
        for (const b of msg.content) {
          const call = wanted.get(b.id);
          if (call && b.type === "toolCall") call.args = b.arguments ?? {};
        }
      } else if (entry.kind === "pi.tool-result" && msg.role === "toolResult" && !msg.isError) {
        const call = wanted.get(msg.toolCallId);
        if (call) call.outputText = msg.content.filter(b => b.type === "text").map(b => b.text).join("").slice(0, 65_536);
      }
    }
  }
  return { matchedSlugs: specs.filter(s => evaluateToolCallEvidence(s.matcher, evidence)).map(s => s.slug) };
}
