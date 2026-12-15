/**
 * The `session.updated` event (Managed Agents: "Emitted when an UpdateSession request changed at least one field.
 * Carries only the fields that changed"). camelRun history has no trace of a session update, so the facade logs the
 * event in the session document (`doc.logged`) and the event list and stream place it among the turns by its time.
 */
import type { Json, LoggedEvent } from "./mapping.ts";

/** The session fields an update can change, as the session object shows them. */
export interface SessionUpdateFields {
  async_tools: unknown;
  title: unknown;
  metadata: unknown;
  budget: unknown;
  agent: unknown;
}

/** JSON with object keys sorted, so two values compare equal whatever order their keys were written in. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

/**
 * The `session.updated` event for an update from `before` to `after`, or null when nothing changed (Managed Agents
 * emits none then). As the vendor documents each field:
 * - `title`: the new title (null when cleared), only when it changed.
 * - `metadata`: the full bag after the update, only when it changed and is not empty (a bag cleared to empty is left
 *   out, though the update still counts as a change).
 * - `budget`: the new budget, or null when removed, only when it changed.
 * - `agent`: the full session agent after the update (not a diff), only when its tools or MCP servers changed.
 */
export function sessionUpdatedEvent(id: string, at: string, before: SessionUpdateFields, after: SessionUpdateFields): LoggedEvent | null {
  const ev: LoggedEvent = { id, processed_at: at, type: "session.updated" };
  let changed = false;
  if (!same(before.async_tools, after.async_tools)) {
    changed = true;
    ev.async_tools = after.async_tools as Json;
  }
  if (!same(before.title, after.title)) {
    changed = true;
    ev.title = (after.title as string | null | undefined) ?? null;
  }
  if (!same(before.metadata ?? {}, after.metadata ?? {})) {
    changed = true;
    const bag = (after.metadata ?? {}) as Record<string, string>;
    if (Object.keys(bag).length > 0) ev.metadata = { ...bag };
  }
  if (!same(before.budget ?? null, after.budget ?? null)) {
    changed = true;
    ev.budget = (after.budget as Json | null | undefined) ?? null;
  }
  const agentOf = (a: unknown) => {
    const o = (a ?? {}) as Json;
    return { mcp_servers: o.mcp_servers ?? [], tools: o.tools ?? [] };
  };
  if (!same(agentOf(before.agent), agentOf(after.agent))) {
    changed = true;
    ev.agent = after.agent as Json;
  }
  return changed ? ev : null;
}

/**
 * Puts each `session.updated` event into `events` (in their order) at its time: after every event at or before it,
 * before the first later one. A turn that starts in the same millisecond comes after the update: the update was
 * answered before the message that started the turn was sent.
 */
export function placeSessionUpdates(events: Json[], updates: LoggedEvent[]): Json[] {
  if (updates.length === 0) return events;
  const out = [...events];
  const sorted = [...updates].sort((a, b) => Date.parse(a.processed_at) - Date.parse(b.processed_at));
  let from = 0;
  for (const u of sorted) {
    const t = Date.parse(u.processed_at);
    let i = from;
    while (i < out.length) {
      const e = out[i]!;
      const et = Date.parse(String(e.processed_at));
      if (et > t || (et === t && e.type === "session.status_running")) break;
      i++;
    }
    out.splice(i, 0, { ...u });
    from = i + 1;
  }
  return out;
}
