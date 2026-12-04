/**
 * Images that tools return inside a codemode script reach the model.
 *
 * pi's codemode hands a schema-less tool's text to the script and leaves its images out, and the script's own result
 * carries only what the script shows with `image()`; so a `browser_screenshot` called from a script used to reach no
 * one. This extension's `afterTool` hook keeps each nested call's images (stored in R2 like any tool image, keyed by
 * the codemode call that made it) and attaches them to that codemode call's result, after its text, each labelled with
 * the tool that produced it. Images the script already showed are not attached twice.
 *
 * It also bounds codemode's per-call timeout: a script may raise its 30 s default with a first line
 * `// @options: {"timeout_ms": 300000}`, up to `CODEMODE_MAX_TIMEOUT_MS`; a larger value is refused, not cut.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { defineExtension, hook, ToolTask, type Extension, type ToolExecutionResult, type ToolHookCall } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import { persistPiImage } from "./image-storage.ts";

export const CODEMODE_MAX_TIMEOUT_MS = 15 * 60_000;
export const CODEMODE_MAX_ATTACHED_IMAGES = 10;

type Block = NonNullable<ToolExecutionResult["output"]>[number];
type ImageBlock = Extract<Block, { type: "image" }>;

/** Where nested calls' images wait for their codemode call to finish (in memory; SQLite rows in the AgentDO). */
export interface CodemodeAttachmentStore {
  add(parentCallId: string, entry: { tool: string; block: ImageBlock }): void;
  take(parentCallId: string): Array<{ tool: string; block: ImageBlock }>;
}

/** A store in the AgentDO's SQLite, so attachments survive an eviction mid-script (rows hold R2 references only). */
export function sqlAttachmentStore(sql: SqlStorage): CodemodeAttachmentStore {
  let ready = false;
  const ensure = () => {
    if (ready) return;
    sql.exec(`CREATE TABLE IF NOT EXISTS codemode_attachments (parent_call_id TEXT NOT NULL, seq INTEGER PRIMARY KEY AUTOINCREMENT, tool TEXT NOT NULL, block_json TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    // Rows of a codemode call that never finished (aborted run) go after a day.
    sql.exec(`DELETE FROM codemode_attachments WHERE created_at < ?1`, Date.now() - 24 * 60 * 60_000);
    ready = true;
  };
  const memory = new Map<string, Array<{ tool: string; block: ImageBlock }>>();
  return {
    add(parent, entry) {
      if (entry.block.data !== "") {
        // Not stored in R2 (no bucket bound): kept in memory only, never as base64 in SQLite.
        memory.set(parent, [...(memory.get(parent) ?? []), entry]);
        return;
      }
      ensure();
      sql.exec(`INSERT INTO codemode_attachments (parent_call_id, tool, block_json, created_at) VALUES (?1, ?2, ?3, ?4)`, parent, entry.tool, JSON.stringify(entry.block), Date.now());
    },
    take(parent) {
      ensure();
      const rows = sql
        .exec<{ tool: string; block_json: string }>(`SELECT tool, block_json FROM codemode_attachments WHERE parent_call_id = ?1 ORDER BY seq`, parent)
        .toArray();
      sql.exec(`DELETE FROM codemode_attachments WHERE parent_call_id = ?1`, parent);
      const mem = memory.get(parent) ?? [];
      memory.delete(parent);
      return [...rows.map((r) => ({ tool: r.tool, block: JSON.parse(r.block_json) as ImageBlock })), ...mem];
    },
  };
}

export function memoryAttachmentStore(): CodemodeAttachmentStore {
  const m = new Map<string, Array<{ tool: string; block: ImageBlock }>>();
  return {
    add: (p, e) => void m.set(p, [...(m.get(p) ?? []), e]),
    take: (p) => {
      const out = m.get(p) ?? [];
      m.delete(p);
      return out;
    },
  };
}

function digestOf(block: ImageBlock): string | null {
  const ref = (block as ImageBlock & { imageRef?: { digest?: string } }).imageRef;
  if (ref?.digest) return ref.digest;
  if (!block.data) return null;
  return createHash("sha256").update(Buffer.from(block.data, "base64")).digest("hex");
}

/** The codemode call's options line `timeout_ms`, when it sets one. */
export function codemodeTimeoutOf(code: unknown): number | undefined {
  if (typeof code !== "string") return undefined;
  const first = code.split("\n", 1)[0]!.trim();
  if (!first.startsWith("// @options:")) return undefined;
  try {
    const opts = JSON.parse(first.slice("// @options:".length).trim()) as { timeout_ms?: unknown };
    return typeof opts.timeout_ms === "number" ? opts.timeout_ms : undefined;
  } catch {
    return undefined;
  }
}

export function createCodemodeAttachmentsExtension(options: { tenantId: string; bucket?: R2Bucket; store: CodemodeAttachmentStore; codemodeToolName?: string }): Extension {
  const codemode = options.codemodeToolName ?? "codemode";
  return defineExtension({
    name: "camelrun-codemode-attachments",
    hooks: [
      hook(ToolTask, {
        beforeTool(call: ToolHookCall) {
          if (call.name !== codemode || call.parent) return;
          const timeout = codemodeTimeoutOf((call.arguments as { code?: unknown } | undefined)?.code);
          if (timeout !== undefined && timeout > CODEMODE_MAX_TIMEOUT_MS) {
            return { block: `codemode_timeout_too_long: timeout_ms ${timeout} is over the ${CODEMODE_MAX_TIMEOUT_MS} ms (15 min) maximum; set a smaller timeout_ms, or split the work into several codemode calls` };
          }
          return;
        },
        async afterTool(call: ToolHookCall, result: ToolExecutionResult) {
          const output = result.output ?? [];
          if (call.parent) {
            const images = output.filter((b): b is ImageBlock => b.type === "image");
            for (const img of images) {
              let stored: Block;
              try {
                stored = await Effect.runPromise(persistPiImage(img, options.tenantId, options.bucket));
              } catch {
                continue;
              }
              if (stored.type === "image") options.store.add(call.parent.callId, { tool: call.name, block: stored as ImageBlock });
            }
            return;
          }
          if (call.name !== codemode) return;
          const attached = options.store.take(call.id);
          if (attached.length === 0) return;
          const shown = new Set(output.filter((b): b is ImageBlock => b.type === "image").map(digestOf).filter(Boolean));
          const fresh = attached.filter((a) => {
            const d = digestOf(a.block);
            if (d && shown.has(d)) return false;
            if (d) shown.add(d);
            return true;
          });
          if (fresh.length === 0) return;
          const kept = fresh.slice(-CODEMODE_MAX_ATTACHED_IMAGES);
          const extra: Block[] = [
            {
              type: "text",
              text: `Images returned by tools the script called (${kept.length}${fresh.length > kept.length ? ` most recent of ${fresh.length}; ${fresh.length - kept.length} earlier not attached` : ""}):`,
            },
          ];
          kept.forEach((a, i) => {
            extra.push({ type: "text", text: `[Image ${i + 1}: from tools.${a.tool}]` });
            extra.push(a.block);
          });
          return { ...result, output: [...output, ...extra] };
        },
      }),
    ],
  });
}
