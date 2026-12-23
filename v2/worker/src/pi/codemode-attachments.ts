/**
 * Images that tools return inside a codemode script reach the model.
 *
 * pi's codemode hands a schema-less tool's text to the script and leaves its images out, and the script's own result
 * carries only what the script shows with `image()`; so a `browser_screenshot` called from a script used to reach no
 * one. This extension's `afterTool` hook keeps each nested call's images (stored in R2 like any tool image, keyed by
 * the codemode call that made it) and attaches them to that codemode call's result, after its text, each labelled with
 * the tool that produced it. Images the script already showed are not attached twice.
 *
 * It also bounds codemode's explicit per-call timeout: scripts have a 15-minute active execution time limit
 * (excluding parked waits), and a first line `// @options: {"timeout_ms": 300000}` sets a lower active-time cap up to
 * `CODEMODE_MAX_TIMEOUT_MS`; a larger value is refused, not cut.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { defineExtension, hook, ToolTask, type Extension, type ToolExecutionResult, type ToolHookCall } from "@earendil-works/pi-durable";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { fitImages } from "@earendil-works/pi-durable/images/fit";
import { imageLimits, type ImageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { isSensitiveMcpTool, redactSensitiveToolArgs, redactSensitiveToolResultText } from "../lib/sensitive-mcp.ts";
import type { NestedToolCallRecord } from "../types.ts";
import { persistPiImage } from "./image-storage.ts";

export const CODEMODE_MAX_TIMEOUT_MS = 15 * 60_000;
/** How long nested tool image attachments stay in SQLite (30 days, covering chained 14-day parked waits). */
export const CODEMODE_ATTACHMENT_TTL_MS = 30 * 24 * 60 * 60_000;
export const CODEMODE_MAX_ATTACHED_IMAGES = 10;
export const MAX_NESTED_OUTPUT_CHARS = 256 * 1024;
const MAX_NESTED_REPLAY_BYTES = 2_000_000;

type Block = NonNullable<ToolExecutionResult["output"]>[number];
type ImageBlock = Extract<Block, { type: "image" }>;

/** Where nested calls' images wait for their codemode call to finish (in memory; SQLite rows in the AgentDO). */
export interface CodemodeAttachmentStore {
  add(parentCallId: string, entry: { tool: string; block: ImageBlock }): void;
  take(parentCallId: string): Array<{ tool: string; block: ImageBlock }>;
}

/** Where nested tool invocations inside a `codemode` call are persisted for history replay and facades. */
export interface CodemodeNestedCallStore {
  start(call: { parentCallId: string; callId: string; name: string; args: Record<string, unknown>; at?: number }): void;
  finish(call: {
    parentCallId: string;
    callId: string;
    name: string;
    args: Record<string, unknown>;
    text: string;
    toolImages?: Array<{ contentType?: string }>;
    isError: boolean;
    at?: number;
  }): void;
  closeRunning(parentCallId: string, at?: number): void;
}

/** A store in the AgentDO's SQLite, so attachments survive an eviction mid-script (rows hold R2 references only). */
export function sqlAttachmentStore(sql: SqlStorage): CodemodeAttachmentStore {
  let ready = false;
  const ensure = () => {
    if (ready) return;
    sql.exec(`CREATE TABLE IF NOT EXISTS codemode_attachments (parent_call_id TEXT NOT NULL, seq INTEGER PRIMARY KEY AUTOINCREMENT, tool TEXT NOT NULL, block_json TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    // Rows of a codemode call that never finished (aborted run) go after 30 days (covering chained 14-day parks).
    sql.exec(`DELETE FROM codemode_attachments WHERE created_at < ?1`, Date.now() - CODEMODE_ATTACHMENT_TTL_MS);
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

export function sqlNestedCallStore(sql: SqlStorage): CodemodeNestedCallStore {
  let ready = false;
  const ensure = () => {
    if (ready) return;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS codemode_nested_calls (
        parent_call_id TEXT NOT NULL,
        call_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        status TEXT NOT NULL,
        output_text TEXT,
        tool_images_json TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_codemode_nested_calls_parent
        ON codemode_nested_calls (parent_call_id, seq);
    `);
      try {
        sql.exec(`ALTER TABLE codemode_nested_calls ADD COLUMN tool_images_json TEXT`);
      } catch {
        // Column already present.
      }
      ready = true;
  };
  return {
    start({ parentCallId, callId, name, args, at = Date.now() }) {
      ensure();
      const safeArgs = isSensitiveMcpTool(name) ? redactSensitiveToolArgs(args) : args;
      sql.exec(
        `INSERT OR IGNORE INTO codemode_nested_calls
           (parent_call_id, call_id, seq, name, args_json, status, created_at)
         VALUES (?1, ?2, COALESCE((SELECT MAX(seq) FROM codemode_nested_calls WHERE parent_call_id = ?1), 0) + 1, ?3, ?4, 'running', ?5)`,
        parentCallId,
        callId,
        name,
        JSON.stringify(safeArgs),
        at,
      );
    },
    finish({ parentCallId, callId, name, args, text, toolImages, isError, at = Date.now() }) {
      ensure();
      const sensitive = isSensitiveMcpTool(name);
      const safeArgs = sensitive ? redactSensitiveToolArgs(args) : args;
      const safeText = sensitive && text !== undefined ? redactSensitiveToolResultText(text, isError) : text;
      const toolImagesJson = toolImages && toolImages.length > 0 ? JSON.stringify(toolImages) : null;
      sql.exec(
        `INSERT INTO codemode_nested_calls
           (parent_call_id, call_id, seq, name, args_json, status, output_text, tool_images_json, is_error, created_at, finished_at)
         VALUES (?1, ?2, COALESCE((SELECT MAX(seq) FROM codemode_nested_calls WHERE parent_call_id = ?1), 0) + 1, ?3, ?4, 'done', ?5, ?6, ?7, ?8, ?8)
         ON CONFLICT(call_id) DO UPDATE SET
           status = 'done',
           output_text = excluded.output_text,
           tool_images_json = excluded.tool_images_json,
           is_error = excluded.is_error,
           finished_at = excluded.finished_at`,
        parentCallId,
        callId,
        name,
        JSON.stringify(safeArgs),
        safeText,
        toolImagesJson,
        isError ? 1 : 0,
        at,
      );
    },
    closeRunning(parentCallId, at = Date.now()) {
      ensure();
      sql.exec(
        `UPDATE codemode_nested_calls
           SET status = 'done',
               output_text = COALESCE(output_text, 'Cancelled when codemode script ended'),
               is_error = 1,
               finished_at = ?2
         WHERE parent_call_id = ?1 AND status = 'running'`,
        parentCallId,
        at,
      );
    },
  };
}

function safeParseArgsObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function safeParseToolImages(raw: string | null): Array<{ contentType?: string }> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as Array<{ contentType?: string }>) : undefined;
  } catch {
    return undefined;
  }
}

export function readNestedCallsByParent(
  sql: Pick<SqlStorage, "exec">,
  parentCallIds: readonly string[],
): Map<string, NestedToolCallRecord[]> {
  const out = new Map<string, NestedToolCallRecord[]>();
  if (parentCallIds.length === 0) return out;
  try {
    const rows = sql
      .exec<{
        parent_call_id: string;
        call_id: string;
        seq: number;
        name: string;
        args_json: string;
        status: string;
        output_text: string | null;
        tool_images_json: string | null;
        is_error: number;
        created_at: number;
        finished_at: number | null;
      }>(
        `SELECT parent_call_id, call_id, seq, name, args_json, status, output_text, tool_images_json, is_error, created_at, finished_at
           FROM codemode_nested_calls
          WHERE parent_call_id IN (SELECT value FROM json_each(?1))
          ORDER BY parent_call_id ASC, seq ASC`,
        JSON.stringify([...new Set(parentCallIds)]),
      )
      .toArray();
    for (const r of rows) {
      const list = out.get(r.parent_call_id) ?? [];
      const toolImages = safeParseToolImages(r.tool_images_json);
      list.push({
        id: r.call_id,
        seq: Number(r.seq),
        name: r.name,
        args: safeParseArgsObject(r.args_json),
        status: r.status === "done" ? "done" : "running",
        ...(r.output_text !== null ? { text: r.output_text } : {}),
        ...(toolImages ? { toolImages } : {}),
        ...(r.is_error ? { isError: true } : {}),
        createdAt: Number(r.created_at),
        finishedAt: r.finished_at === null ? null : Number(r.finished_at),
      });
      out.set(r.parent_call_id, list);
    }
  } catch {
    // Table does not exist yet if no codemode nested calls have run on this DO.
  }
  return out;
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

function asArgsObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function extractNestedResultText(result: ToolExecutionResult): string {
  const parts = (result.output ?? [])
    .filter((b): b is Extract<Block, { type: "text" }> => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text);
  let text = parts.join("\n");
  if (!text && result.isError) {
    const diagnostics = (result as { diagnostics?: Array<{ message?: unknown }> }).diagnostics ?? [];
    text = diagnostics
      .map((d) => (typeof d?.message === "string" ? d.message : ""))
      .filter(Boolean)
      .join("\n");
  }
  return text;
}

/** The codemode call's options line `timeout_ms`, when it sets one. */
export function codemodeTimeoutOf(code: unknown): number | undefined {
  if (typeof code !== "string") return undefined;
  try {
    return parseCodemodeSource(code).options.timeoutMs;
  } catch {
    return undefined;
  }
}

function attachCodemodeImages(
  callId: string,
  result: ToolExecutionResult,
  store: CodemodeAttachmentStore,
): ToolExecutionResult | undefined {
  const attached = store.take(callId);
  if (attached.length === 0) return undefined;
  const output = result.output ?? [];
  const shown = new Set(output.filter((b): b is ImageBlock => b.type === "image").map(digestOf).filter(Boolean));
  const fresh = attached.filter((a) => {
    const d = digestOf(a.block);
    if (d && shown.has(d)) return false;
    if (d) shown.add(d);
    return true;
  });
  if (fresh.length === 0) return undefined;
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
}

export function createCodemodeAttachmentsExtension(options: {
  tenantId: string;
  bucket?: R2Bucket;
  store: CodemodeAttachmentStore;
  nestedCalls?: CodemodeNestedCallStore;
  codemodeToolName?: string;
  imageProcessor?: ImageProcessor;
  getImageLimits?: () => ImageLimits;
  attachOnTopLevel?: boolean;
}): Extension {
  const codemode = options.codemodeToolName ?? "codemode";
  return defineExtension({
    name: "camelrun-codemode-attachments",
    hooks: [
      hook(ToolTask, {
        beforeTool(call: ToolHookCall) {
          if (call.parent) {
            options.nestedCalls?.start({
              parentCallId: call.parent.callId,
              callId: call.id,
              name: call.name,
              args: asArgsObject(call.arguments),
            });
            return;
          }
          if (call.name !== codemode) return;
          const timeout = codemodeTimeoutOf((call.arguments as { code?: unknown } | undefined)?.code);
          if (timeout !== undefined && timeout > CODEMODE_MAX_TIMEOUT_MS) {
            return { block: `codemode_timeout_too_long: timeout_ms ${timeout} is over the ${CODEMODE_MAX_TIMEOUT_MS} ms (15 min) maximum; set a smaller timeout_ms, or split the work into several codemode calls` };
          }
          return;
        },
        async afterTool(call: ToolHookCall, result: ToolExecutionResult) {
          const output = result.output ?? [];
          if (call.parent) {
            const rawImages = output.filter((b): b is ImageBlock => b.type === "image");
            let imagesToStore = rawImages;
            if (rawImages.length > 0 && options.imageProcessor) {
              const fitted = await fitImages(rawImages, options.getImageLimits?.() ?? imageLimits(undefined), options.imageProcessor);
              if (fitted.kind === "fitted") {
                imagesToStore = fitted.content.filter((b): b is ImageBlock => b.type === "image");
              }
            }
            const toolImages =
              imagesToStore.length > 0
                ? imagesToStore.map((img) => ({ contentType: img.mimeType ?? "application/octet-stream" }))
                : undefined;
            options.nestedCalls?.finish({
              parentCallId: call.parent.callId,
              callId: call.id,
              name: call.name,
              args: asArgsObject(call.arguments),
              text: extractNestedResultText(result).slice(0, MAX_NESTED_OUTPUT_CHARS),
              ...(toolImages ? { toolImages } : {}),
              isError: result.isError === true,
            });
            for (const img of imagesToStore) {
              let stored: Block;
              try {
                stored = await persistPiImage(img, options.tenantId, options.bucket);
              } catch {
                continue;
              }
              if (stored.type === "image") options.store.add(call.parent.callId, { tool: call.name, block: stored as ImageBlock });
            }
            return;
          }
          if (call.name !== codemode) return;
          options.nestedCalls?.closeRunning(call.id);
          if (options.attachOnTopLevel === false) return;
          return attachCodemodeImages(call.id, result, options.store);
        },
      }),
    ],
  });
}

/**
 * Pi bounds output *after* afterTool, then derives a schema-less nested call's value from
 * that preview. Move the text into the same durable call's details instead. The codemode
 * waiter restores it on first delivery and replay. Do this last, after history and images
 * saw the original blocks. Match Pi's textOf (newlines between text blocks, no images).
 */
function nestedTextResult(result: ToolExecutionResult, mcp: boolean): ToolExecutionResult | undefined {
  if (result.isError) return;
  const { structuredOutput } = result;
  let { details } = result;
  if (structuredOutput === undefined) {
    const text = extractNestedResultText(result);
    if (!text) return;
    details = { camelRunNestedText: text, ...(details === undefined ? {} : { original: details }) };
  } else if (!mcp) return;
  // V2-L63: Pi stores MCP values directly. Apply the same replay guard to them.
  // Pi writes NestedCallDoc as one JSON row. Leave room in the 2 MiB DO SQLite row
  // for the revision envelope and count JSON escaping as well as UTF-8.
  if (Buffer.byteLength(JSON.stringify({ details, structuredOutput, diagnostics: result.diagnostics, usage: result.usage })) > MAX_NESTED_REPLAY_BYTES) {
    return {
      ...result,
      structuredOutput: undefined,
      isError: true,
      output: [{
        type: "text",
        text: `Tool succeeded but its result exceeds the SQLite replay limit of ${MAX_NESTED_REPLAY_BYTES.toLocaleString("en-US")} bytes of serialized JSON. Request fewer fields or smaller pages, or have the tool write the output to a file and return its path.`,
      }],
    };
  }
  return { ...result, output: [], details };
}

/**
 * Attaches stored nested tool images onto the top-level `codemode` result AFTER `fit-images` and
 * `camelrun-image-storage` have run, so pre-persisted R2 `imageRef` blocks (`data: ""`) are never re-fed to
 * `fitImages` or re-persisted.
 */
export function createCodemodeAttachOutputExtension(options: {
  store: CodemodeAttachmentStore;
  mcpTools?: ReadonlyMap<string, unknown>;
  codemodeToolName?: string;
}): Extension {
  const codemode = options.codemodeToolName ?? "codemode";
  return defineExtension({
    name: "camelrun-codemode-attach-output",
    hooks: [
      hook(ToolTask, {
        afterTool(call: ToolHookCall, result: ToolExecutionResult) {
          if (call.parent) return nestedTextResult(result, options.mcpTools?.has(call.name) === true);
          if (call.name !== codemode) return;
          return attachCodemodeImages(call.id, result, options.store);
        },
      }),
    ],
  });
}
