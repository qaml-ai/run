/**
 * Remote isolated codemode extension for CamelRun v2 (`camelrun-v2-prod`).
 *
 * INVARIANT: This module MUST ONLY import `RemoteCodemodeSandbox` from
 * `@earendil-works/pi-codemode/portable`. It MUST NEVER import
 * `@earendil-works/pi-codemode/cloudflare` or `quickjs-wasi`, ensuring that
 * `quickjs.wasm` (623 KiB) stays exclusively inside the dedicated
 * `camelrun-v2-codemode-sandbox` Worker.
 */
import { Buffer } from "node:buffer";
import { newCryptoSeed } from "../../../codemode-sandbox/src/crypto.ts";
import { guestFetch, scriptPrefix, scriptWithBytes, VM_HEAP } from "../../../codemode-sandbox/src/guest.ts";
import { webInstructions } from "./web/codemode.ts";
import { DECIDE_DOC } from "../decision-docs.ts";
import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import {
  RemoteCodemodeSandbox,
  type CodemodeRemote,
  type CodemodeRun,
  type CodemodeRunOptions,
  type CodemodeSandboxBase,
} from "@earendil-works/pi-codemode/portable";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import {
  CODEMODE_TOOL_NAME,
  createCodemodeExtension,
  CodemodeStoreDoc,
  createCodemodeTool,
  namespacesOf,
  type CodemodeGlobal,
  type CodemodeToolInput,
  type CodemodeToolOptions,
} from "@earendil-works/pi-durable/codemode";
import {
  defineDoc,
  GenerationTask,
  hook,
  LiveDoc,
  type DocumentWatch,
  type ToolDiagnostic,
  type Extension,
  type JsonObject,
  type LiveState,
  type PromptInput,
  type PromptSection,
  type TaskId,
  type ToolTaskInput,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  isClassAParkedCall,
  type CodemodeParkBarrierPredicate,
} from "../lib/codemode-park-policy.ts";
import { logEvent } from "../lib/reliable.ts";
import type { Env } from "../types.ts";
import { CODEMODE_MAX_TIMEOUT_MS } from "./codemode-attachments.ts";
import {
  CODEMODE_JOURNAL_RECOVERY_BYTES,
  CODEMODE_LEGACY_JOURNAL_BYTES,
  CODEMODE_NESTED_ARGS_BUDGET_BYTES,
  hydrateBlob,
  journalRecoveryMessage,
  jsonBytes,
  measureJournalBytes,
  memoryReplayBlobStore,
  nestedArgsBudgetMessage,
  spillIfLarge,
  sqlReplayBlobStore,
  type CodemodeReplayBlobStore,
} from "./codemode-replay-blobs.ts";

export const DEFAULT_CODEMODE_INTERRUPT_BUDGET = 500_000;
export const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = VM_HEAP;
/** Default active-execution cap (excluding parked waits): 15 min, matching `CODEMODE_MAX_TIMEOUT_MS`. */
export const DEFAULT_CODEMODE_MAX_ACTIVE_MS = CODEMODE_MAX_TIMEOUT_MS;
/** Fallback poll interval while the VM sits idle with outstanding nested calls. */
export const DEFAULT_CODEMODE_BARRIER_POLL_MS = 5_000;
// V2-L98. Pi 1.10 stores both input.call.arguments and checkpoint.arguments
// in one pi_tasks record before execution. Keep the pair within 8 MB, leaving
// the rest of the 8 MiB SQLite row for the task envelope and other columns.
const MAX_NESTED_ARGUMENT_BYTES = 8_000_000 / 2;

export interface CamelRunCodemodeOptions {
  /** Worker env carrying the `CODEMODE_SANDBOX` cross-worker Durable Object binding. */
  env?: Pick<Env, "CODEMODE_SANDBOX">;
  /** Durable Object instance name (e.g. `${agentId}:${conversationId}`), or factory returning it. */
  instanceName?: string | (() => string);
  /**
   * Optional remote stub factory (e.g. for Miniflare multi-worker or in-process tests).
   * When omitted, resolves `env.CODEMODE_SANDBOX.getByName(instanceName)`.
   */
  remote?: () => CodemodeRemote;
  /** Interrupt polls budget per script execution (default 500,000). */
  interruptBudget?: number;
  /** Maximum QuickJS heap memory in bytes (default 32 MiB). */
  memoryLimitBytes?: number;
  /** Whether to expose `models.*` inside codemode scripts (default `false`). */
  models?: boolean;
  /** Optional host globals exposed to scripts. */
  globals?: readonly CodemodeGlobal[] | (() => readonly CodemodeGlobal[]);
  /**
   * Barrier predicate deciding when an outstanding nested call allows the outer `codemode` tool
   * to park and tear down its sandbox (default: Class A `isClassAParkedCall`).
   */
  shouldParkNestedCall?: CodemodeParkBarrierPredicate;
  /** Active-execution budget in ms, excluding parked wait time (default 15 min). */
  maxActiveMs?: number;
  /** Fallback barrier re-check interval in ms when idle with outstanding calls (default 5 s). */
  barrierPollMs?: number;
  /** AgentDO SQLite. Large global payloads spill here so the Pi journal stays small (V2-L108). */
  sql?: SqlStorage;
}

type CodemodeParkCheckpoint = { activeMs: number };

// Mirrors private CodemodeRunDoc in @earendil-works/pi-durable (dist/codemode/codemode.js, kind "pi.codemode.run", v1); re-check on pi bumps.
const CodemodeRunReadDoc = defineDoc<{ result?: JsonObject }>({
  kind: "pi.codemode.run",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => false,
});

// Read-only view of Pi 1.10's task journal for scripts parked before V2-L99.
const CodemodeJournalReadDoc = defineDoc<{ entries: { global?: { name: string } }[] }>({
  kind: "pi.codemode.journal",
  version: 1,
  scope: "task",
  initial: () => ({ entries: [] }),
  checkpointWhen: () => false,
});

export function createCamelRunCodemodeSandbox(
  options: CamelRunCodemodeOptions,
): RemoteCodemodeSandbox {
  const resolveRemote = (): CodemodeRemote => {
    if (options.remote) {
      return options.remote();
    }
    const binding = options.env?.CODEMODE_SANDBOX;
    if (!binding) {
      throw new Error(
        "CODEMODE_SANDBOX Durable Object binding is not configured on this Worker",
      );
    }
    const name =
      typeof options.instanceName === "function"
        ? options.instanceName()
        : options.instanceName || "default";
    return binding.getByName(name) as unknown as CodemodeRemote;
  };

  return new RemoteCodemodeSandbox({
    remote: resolveRemote,
    interruptBudget: options.interruptBudget ?? DEFAULT_CODEMODE_INTERRUPT_BUDGET,
    memoryLimitBytes: options.memoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
  });
}

const DATE_HINT = 'No Intl in QuickJS. Use await formatDateTime(date, "en-GB", {timeZone: "Europe/Madrid", timeStyle: "short"}) for zoned times.';

// The bridge is asynchronous. Use the host IANA rules and let Pi journal the
// answer, so a tzdata update during a park cannot change a replayed value.
export const formatDateTimeGlobal: CodemodeGlobal = {
  name: "formatDateTime",
  spread: true,
  async execute(args) {
    if (!Array.isArray(args)) throw new TypeError(DATE_HINT);
    const [value, locales, options] = args;
    if (typeof value !== "string" && typeof value !== "number") throw new TypeError("Expected a Date, ISO string or epoch milliseconds");
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new RangeError("Invalid date");
    return new Intl.DateTimeFormat(locales, options).format(date);
  },
};

const EXTRACT_DOC = 'Clairic extracts typed values from text, images or PDFs (platform credits): await camelrun.extract({state, fields: {id: {type: "text"}}}).';
const WORKFLOW_ALIAS = " In workflows, wf.decide is an alias.";

export function createCamelRunCodemodeExtension(
  options: CamelRunCodemodeOptions,
): Extension {
  const sandbox = createCamelRunCodemodeSandbox(options);
  // A warm conversation can outlive an agent config update. Resolve the same globals for each prompt and execution.
  const globals = options.globals;
  const getGlobals = typeof globals === "function" ? globals : () => globals ?? [];
  const baseToolOptions: Omit<CodemodeToolOptions, "sandbox"> = {
    models: options.models ?? false,
    // Keep callable schemas in the first prompt, including history on Managed Agents.
    // Pi's default of zero requires a separate api() call to see them.
    inlineBudget: 3000,
  };
  const extension = createCodemodeExtension({ sandbox, ...baseToolOptions });
  const shouldPark = options.shouldParkNestedCall ?? isClassAParkedCall;
  const maxActiveMs =
    typeof options.maxActiveMs === "number" && Number.isFinite(options.maxActiveMs) && options.maxActiveMs > 0
      ? options.maxActiveMs
      : DEFAULT_CODEMODE_MAX_ACTIVE_MS;
  const barrierPollMs =
    typeof options.barrierPollMs === "number" && Number.isFinite(options.barrierPollMs) && options.barrierPollMs > 0
      ? options.barrierPollMs
      : DEFAULT_CODEMODE_BARRIER_POLL_MS;
  const replayBlobs = options.sql ? sqlReplayBlobStore(options.sql) : memoryReplayBlobStore();

  // Replace `extension.tools[0]` directly (never `wrapTool`, whose `composites` check forbids outer parks).
  const tools = extension.tools?.map((tool) =>
    tool.name === CODEMODE_TOOL_NAME
      ? ({
          ...tool,
          description: tool.description +
            "\nStore at most 262,144 characters of JSON per value, store only extracted data. Changes commit only if the script succeeds." +
            " Escape backticks in template literals and avoid shadowing globals like text()." +
            " Use crypto.randomUUID() or crypto.getRandomValues(integerArray). No crypto.subtle." +
            " No Node or raw network. setTimeout and setInterval count against the script timeout. Clear intervals before waiting for input. See enabled fetch and file helpers in the system prompt. " + DATE_HINT,
          execute: (args, api, context) =>
            executeParkableCodemode(args as CodemodeToolInput, api, context, {
              sandbox,
              baseToolOptions: { ...baseToolOptions, globals: [...getGlobals(), formatDateTimeGlobal] },
              shouldPark,
              maxActiveMs,
              barrierPollMs,
              replayBlobs,
              sql: options.sql,
            }),
        } as ToolRegistration)
      : tool,
  );
  return {
    ...extension,
    ...(tools ? { tools } : {}),
    // Pi retains the original system sections and appends updates to the transcript. Remove revoked
    // helper hints from earlier codemode sections in the outgoing request, leaving stored history alone.
    hooks: [...(extension.hooks ?? []), hook(GenerationTask, {
      beforeRequest({ messages }) {
        const names = new Set(getGlobals().map(g => g.name));
        if (names.has("camelrun.decide") && names.has("camelrun.extract")) return;
        return { messages: messages.map(message => {
          if (message.role !== "system" || !message.sections?.codemode) return message;
          let text = message.sections.codemode;
          if (!names.has("camelrun.decide")) {
            text = text.replace(DECIDE_DOC + WORKFLOW_ALIAS, "").replace(DECIDE_DOC, "");
          }
          // Older Clairic prompts included a classification hint after the example.
          text = text.replace(EXTRACT_DOC + " Use Clef/Jev for classification or scoring.", EXTRACT_DOC);
          if (!names.has("camelrun.extract")) text = text.replace(EXTRACT_DOC, "");
          if (text === message.sections.codemode) return message;
          return { ...message, sections: { ...message.sections, codemode: text.replace(/\n+<\/codemode>$/, "\n</codemode>") } };
        }) };
      },
    })],
    sections: extension.sections?.map((s) => s.key === CODEMODE_TOOL_NAME
      ? gateCodemodeSection(s, getGlobals)
      : s),
  };
}

function parseVmCallId(key: string | undefined): number | undefined {
  if (!key || !key.startsWith("c")) return undefined;
  const id = Number(key.slice(1));
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function stripTimeoutOption(source: string): { code: string; timeoutMs?: number } {
  try {
    const parsed = parseCodemodeSource(source);
    if (parsed.options.timeoutMs === undefined) return { code: source };
    const header =
      parsed.options.maxOutputTokens !== undefined
        ? `// @options: ${JSON.stringify({ max_output_tokens: parsed.options.maxOutputTokens })}`
        : "//";
    return { code: `${header}${parsed.code}`, timeoutMs: parsed.options.timeoutMs };
  } catch {
    return { code: source };
  }
}

function activeTimeoutResult(limitMs: number): ToolExecutionResult {
  return {
    output: [{ type: "text", text: `Script exceeded active execution time limit (${limitMs}ms).` }],
    isError: true,
  };
}

function logIfResumeIncompatible(result: ToolExecutionResult | ToolPark, api: ToolExecutionApi): void {
  if (result.kind !== undefined || result.isError !== true) return;
  const first = result.output?.[0];
  if (first?.type === "text" && first.text.startsWith("The script cannot resume:")) {
    logEvent("codemode_resume_incompatible", { taskId: api.taskId, callId: api.callId, detail: first.text.slice(0, 300) });
  }
}

// V2-L62: QuickJS can report the argument's column instead of the callee's.
// Look only on the first stack frame's line. Keep template boundaries and
// line numbers, but ignore calls and declarations in comments and strings.
function notCallableHint(text: string, code: string): string {
  const frame = /(?:^|\nScript error:\n)TypeError: not a function\s+at [^\n]*?\(codemode\.js:(\d+):\d+\)/.exec(text);
  if (!frame) return "";
  const source = code.replace(/\/\/[^\r\n]*|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gs, token => {
    const lines = token.replace(/[^\r\n]/g, "");
    return token.startsWith("`") ? "`" + lines + "`" : " " + lines;
  });
  const line = source.split(/\r\n?|\n/)[Number(frame[1]) - 1] ?? "";
  if (/`\.?[\w$]+(?:\.[\w$]+)*`/.test(line)) {
    return "\nHint: Unescaped backticks end a template literal early and turn the next part into a tagged template call. Escape them as \\` or use single or double quotes.";
  }
  const declarations = source.matchAll(/\b(?:const|let|var|function)\s+(text|image|store|load|exit|api|searchTools|describeTool|describeNamespace|formatDateTime)\b(?!\$)/g);
  const shadowed = new Set(Array.from(declarations, m => m[1]));
  for (const [, name] of line.matchAll(/\b(?<!\$|\.\s*|\bfunction\s+)(\w+)\s*\(/g)) {
    if (shadowed.has(name)) {
      return `\nHint: The local declaration of ${name} shadows the codemode ${name}() function. Rename it` +
        (name === "text" ? " or return the value instead." : ".");
    }
  }
  return "";
}

// V2-L66: QuickJS counts UTF-8 bytes. Pi (pi-codemode/dist/runtime/vm.js)
// and scriptWithBytes both prepend ASCII on line one. Only match a direct
// compiler frame. A later codemode.js frame can be the caller of JSON.parse.
function syntaxHint(text: string, code: string, files?: boolean): string {
  const frame = /^Script error:\nSyntaxError: Unexpected (identifier|token) '([^'\n]+)'\s+at codemode\.js:(\d+):(\d+)/.exec(
    text.slice(text.lastIndexOf("Script error:\n")),
  );
  if (!frame) return "";
  const [, kind, token, row, column] = frame;
  const line = code.split(/\r\n?|[\n\u2028\u2029]/)[Number(row) - 1];
  if (!line) return "";
  let index = Number(column) - 1;
  if (row === "1") {
    if (files === undefined) return "";
    index -= "(async () => {".length + scriptPrefix(files).length;
  }
  if (index < 0) return "";
  const before = Buffer.from(line).toString("utf8", 0, index);
  if (!line.startsWith(token, before.length)) return "";
  const position = [...before].length + 1;
  const quote = before.at(-1);
  const location = `\nHint: In your script this is line ${row}, column ${position}.`;
  if (kind === "identifier" && quote && /['"`]/.test(quote)) {
    return location + ` Check whether the preceding quote ended the string early. Escape it as \\${quote} in JavaScript (one backslash) or use a different delimiter.`;
  }
  return position === Number(column) ? "" : location;
}

export function rewriteCodemodeFailureOutput(
  result: ToolExecutionResult, code?: string, storeValues?: Readonly<Record<string, unknown>>, files?: boolean,
): ToolExecutionResult {
  if (result.isError !== true || !result.output?.length) return result;
  const output = result.output.map(block => block.type !== "text" ? block : {
    ...block, text: block.text.replaceAll("No tool calls were made.",
      `No registered tools called; ${guestFetch} requests or file operations in the script may already have happened.`),
  });
  const text = output.map(b => b.type === "text" ? b.text : "").join("\n");
  const note = "Note: Any store() changes made during this failed script were discarded.";
  let suffix = text.includes(note) ? "" : "\n" + note;
  if (code) suffix += notCallableHint(text, code) || syntaxHint(text, code, files);
  if (/Intl.*not defined/.test(text)) suffix += "\n" + DATE_HINT;
  if (/ReferenceError: ['"]?fs['"]? is not defined/.test(text)) {
    suffix += '\nHint: fs needs the files builtin. Use searchTools("file") to find registered file tools.';
  }
  if (code && /\bundefined\b/i.test(text) && !text.includes("Missing store() key(s):")) {
    const missing = new Set<string>();
    for (const match of code.matchAll(/\bload\s*\(\s*(?:"([^"\\]+)"|'([^'\\]+)')\s*\)/g)) {
      const key = match[1] ?? match[2]!;
      if (!Object.hasOwn(storeValues ?? {}, key)) missing.add(key);
      if (missing.size === 5) break;
    }
    if (missing.size) suffix += "\nMissing store() key(s): " + [...missing].map(k => JSON.stringify(k)).join(", ") +
      " (load() returns undefined when a key is missing or its earlier script failed).";
  }
  const last = output.findLast(b => b.type === "text");
  if (last?.type === "text") last.text += suffix;
  else output.push({ type: "text", text: suffix.trimStart() });
  return { ...result, output };
}

function singleArgumentKey(parameters: unknown, value: unknown): string | undefined {
  const schema = parameters as { type?: string; required?: string[]; properties?: Record<string, { type?: string }> };
  if (schema?.type !== "object" || !schema.properties || Object.keys(schema.properties).length !== 1 ||
      !Array.isArray(schema.required) || schema.required.length !== 1) return;
  const [key] = schema.required;
  if (typeof key !== "string" || !Object.hasOwn(schema.properties, key)) return;
  const type = schema.properties[key]?.type;
  if (type === "integer" ? Number.isInteger(value) : type === (Array.isArray(value) ? "array" : typeof value)) return key;
}

async function executeParkableCodemode(
  args: CodemodeToolInput,
  api: ToolExecutionApi,
  context: Context,
  opts: {
    sandbox: RemoteCodemodeSandbox;
    baseToolOptions: Omit<CodemodeToolOptions, "sandbox">;
    shouldPark: CodemodeParkBarrierPredicate;
    maxActiveMs: number;
    barrierPollMs: number;
    replayBlobs: CodemodeReplayBlobStore;
    sql?: SqlStorage;
  },
): Promise<ToolExecutionResult | ToolPark> {
  // V2-L74: keep child progress and preview warnings visible even if the script discards the nested result.
  const childNotes = new Map<string, ToolDiagnostic>();
  let files: boolean | undefined;
  const finish = async (result: ToolExecutionResult | ToolPark) => {
    logIfResumeIncompatible(result, api);
    if (result.kind !== undefined) return result;
    if (childNotes.size) result = { ...result, diagnostics: [...(result.diagnostics ?? []), ...childNotes.values()] };
    if (!result.isError) return result;
    const code = typeof args.code === "string" ? args.code : undefined;
    const values = code && /\bload\s*\(/.test(code)
      ? (await api.snapshot(CodemodeStoreDoc, api.conversationId, context).catch(() => undefined))?.values : undefined;
    return rewriteCodemodeFailureOutput(result, code, values, files);
  };
  const stripped = typeof args.code === "string" ? stripTimeoutOption(args.code) : { code: args.code };
  const sanitizedArgs = stripped.code === args.code ? args : { ...args, code: stripped.code };
  const effectiveMaxActiveMs =
    stripped.timeoutMs !== undefined ? Math.min(opts.maxActiveMs, stripped.timeoutMs) : opts.maxActiveMs;
  const checkpointActiveMs = (api.checkpoint as CodemodeParkCheckpoint | undefined)?.activeMs;
  const priorActiveMs =
    typeof checkpointActiveMs === "number" && Number.isFinite(checkpointActiveMs) && checkpointActiveMs >= 0
      ? checkpointActiveMs
      : 0;
  const remainingActiveMs = effectiveMaxActiveMs - priorActiveMs;
  const attemptStartedAt = api.now();
  if (remainingActiveMs <= 0) {
    const existing = await api.snapshot(CodemodeRunReadDoc, api.taskId, context);
    if (existing?.result !== undefined) {
      const existingResult = existing.result as unknown as ToolExecutionResult;
      return finish(existingResult);
    }
    return finish(activeTimeoutResult(effectiveMaxActiveMs));
  }

  // V2-L108. Measure the journal in SQLite. Loading it here would copy the same
  // oversized state recovery is trying to survive.
  const journalBytes = opts.sql ? measureJournalBytes(opts.sql, Number(api.taskId)) : 0;
  if (journalBytes > CODEMODE_JOURNAL_RECOVERY_BYTES) {
    opts.replayBlobs.deleteTask(Number(api.taskId));
    return finish({
      output: [{ type: "text", text: journalRecoveryMessage(journalBytes) }],
      isError: true,
    });
  }
  const spillEnabled = journalBytes <= CODEMODE_LEGACY_JOURNAL_BYTES;
  const pendingGlobalIds = new Map<string, number[]>();
  const globalKey = (name: string, args: unknown) => name + "\0" + (JSON.stringify(args) ?? "");
  const enqueueGlobal = (name: string, args: unknown, id: number) => {
    const key = globalKey(name, args);
    const queue = pendingGlobalIds.get(key) ?? [];
    queue.push(id);
    pendingGlobalIds.set(key, queue);
  };
  const takeGlobalId = (name: string, args: unknown) => pendingGlobalIds.get(globalKey(name, args))?.shift();
  let nestedArgBytes = 0;
  const countedNested = new Set<number>();
  const globalCallIds = new Set<number>();

  const innerController = new AbortController();
  const innerContext = withAbortSignal(innerController.signal, context);
  const watchController = new AbortController();
  const watchContext = withAbortSignal(watchController.signal, context);

  const unansweredCalls = new Set<number>();
  const activeNested = new Map<number, { taskId: TaskId; toolName: string; startedAt: number }>();
  const pendingCommits = new Set<Promise<unknown>>();
  let vmIssued = 0;
  let deliveredSeq = 0;
  let lastIdleSeq = -1;
  let lastIdleIssued = -1;
  let pendingAdmissions = 0;
  let inFlightCommits = 0;
  let stateVersion = 0;
  let finished = false;
  let parked = false;
  let timedOut = false;
  let parkedTaskIds: TaskId[] = [];
  let barrierInFlight: Promise<void> | undefined;
  let recheckNeeded = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let liveWatch: DocumentWatch<Readonly<LiveState>> | undefined;
  let liveWatchAttached = false;
  let liveWatchPromise: Promise<void> | undefined;

  const clearFallbackTimer = (): void => {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
  };

  const isBarrierReadySync = (): boolean =>
    !finished &&
    !parked &&
    !timedOut &&
    !innerController.signal.aborted &&
    !context.abortSignal?.aborted &&
    inFlightCommits === 0 &&
    pendingAdmissions === 0 &&
    lastIdleSeq === deliveredSeq &&
    lastIdleIssued === vmIssued &&
    unansweredCalls.size > 0 &&
    unansweredCalls.size === activeNested.size &&
    [...unansweredCalls].every((id) => activeNested.has(id));

  const armFallbackTimer = (): void => {
    if (fallbackTimer !== undefined || !isBarrierReadySync()) return;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      scheduleBarrierCheck();
    }, opts.barrierPollMs);
  };

  const activeTimer = setTimeout(() => {
    if (finished || parked || timedOut || context.abortSignal?.aborted) return;
    timedOut = true;
    clearFallbackTimer();
    innerController.abort(new Error("codemode_active_timeout"));
  }, remainingActiveMs);

  const runBarrierCheck = async (): Promise<void> => {
    while (isBarrierReadySync()) {
      clearFallbackTimer();
      recheckNeeded = false;
      const epoch = stateVersion;
      const entries = [...activeNested.values()];
      let records: Awaited<ReturnType<ToolExecutionApi["getTask"]>>[];
      try {
        records = await Promise.all(entries.map((entry) => api.getTask(entry.taskId, watchContext)));
      } catch (err) {
        if (!finished && !parked && !timedOut && !watchController.signal.aborted) {
          logEvent("codemode_barrier_check_failed", {
            taskId: api.taskId,
            callId: api.callId,
            phase: "getTask",
            error: err instanceof Error ? err.message : String(err),
          });
          armFallbackTimer();
        }
        return;
      }
      if (epoch !== stateVersion || !isBarrierReadySync()) {
        if (recheckNeeded || isBarrierReadySync()) continue;
        return;
      }
      const now = api.now();
      const allParked = entries.every((entry, i) =>
        opts.shouldPark({
          taskId: entry.taskId,
          toolName: entry.toolName,
          status: records[i]?.state.status,
          abortRequested: records[i]?.abortRequested === true,
          startedAt: entry.startedAt,
          now,
        }),
      );
      if (allParked) {
        clearFallbackTimer();
        parkedTaskIds = entries.map((entry) => entry.taskId);
        parked = true;
        innerController.abort(new Error("codemode_park"));
        return;
      }
      if (!recheckNeeded) {
        armFallbackTimer();
        break;
      }
    }
  };

  const scheduleBarrierCheck = (): void => {
    if (finished || parked || timedOut) return;
    if (barrierInFlight) {
      recheckNeeded = true;
      return;
    }
    if (!isBarrierReadySync()) return;
    barrierInFlight = runBarrierCheck().finally(() => {
      barrierInFlight = undefined;
      if (recheckNeeded && !finished && !parked && !timedOut) {
        recheckNeeded = false;
        scheduleBarrierCheck();
      }
    });
  };

  const attachLiveWatch = (): void => {
    if (liveWatchAttached || liveWatchPromise || finished || parked || timedOut) return;
    liveWatchPromise = api
      .watchDoc(LiveDoc, api.conversationId, watchContext)
      .then(async (watch) => {
        if (!watch) return;
        if (finished || parked || timedOut || watchController.signal.aborted) {
          await watch.stop().catch(() => {});
          return;
        }
        liveWatch = watch;
        liveWatchAttached = true;
        watch.start(async (call) => {
          if (call.kind !== "value" || activeNested.size === 0 || finished || parked || timedOut) return;
          const slots = call.value.nestedTools;
          if (!slots?.length) return;
          const tracked = new Set([...activeNested.values()].map((entry) => entry.taskId));
          if (slots.some((slot) => tracked.has(slot.taskId) && (slot.status === "sleeping" || slot.status === "waiting"))) {
            scheduleBarrierCheck();
          }
        });
        scheduleBarrierCheck();
      })
      .catch((err) => {
        if (!finished && !parked && !timedOut && !watchController.signal.aborted) {
          logEvent("codemode_barrier_check_failed", {
            taskId: api.taskId,
            callId: api.callId,
            phase: "watchDoc",
            error: err instanceof Error ? err.message : String(err),
          });
          armFallbackTimer();
        }
      })
      .finally(() => {
        liveWatchPromise = undefined;
      });
  };

  // Pi snapshots the tools on first execution but omits their discovery
  // namespaces. Keep the same grouping across restarts and approval parks.
  let namespaces: Map<string, string> | undefined;
  let cryptoSeed: number[] | null = null;
  let replayDecodes = 0;
  const directMcp: string[] = [];
  let builtinBash = false;
  const schemas = new Map<string, unknown>();
  const replayKeys = new Map<number, string | undefined>();
  const instrumentedSandbox = {
    start(code: string, runOptions: CodemodeRunOptions): CodemodeRun {
      const names = new Set(runOptions.globals?.map(g => g.name));
      const groups = new Map<string, string[]>();
      for (const tool of runOptions.tools ?? []) {
        const namespace = namespaces?.get(tool.name);
        if (!namespace) continue;
        if (!groups.has(namespace)) groups.set(namespace, []);
        groups.get(namespace)!.push(tool.jsName ?? tool.name);
      }
      if (directMcp.length && !groups.has("mcp")) groups.set("mcp", []);
      files = names.has("__part");
      const script = scriptWithBytes(code, names.has("__get"), files, [...groups], directMcp, cryptoSeed, replayDecodes);
      const innerRun = opts.sandbox.start(script, {
        ...runOptions,
        onCall(call) {
          clearFallbackTimer();
          unansweredCalls.add(call.id);
          vmIssued = Math.max(vmIssued, call.id);
          stateVersion++;
          // Normalize before Pi compares replayed calls with their recorded arguments.
          let issued = call;
          if (issued.target === "global") {
            const args = spillEnabled
              ? spillIfLarge(opts.replayBlobs, Number(api.taskId), issued.id, "args", issued.args)
              : issued.args;
            issued = { ...issued, args };
            globalCallIds.add(issued.id);
            enqueueGlobal(issued.name, issued.args, issued.id);
          }
          const value = issued.args;
          if (issued.target === "tool" && (Array.isArray(value) || typeof value === "string" ||
              typeof value === "number" || typeof value === "boolean")) {
            const key = replayKeys.has(issued.id) ? replayKeys.get(issued.id)
              : builtinBash && issued.name === "bash" && typeof value === "string" ? "command"
              : singleArgumentKey(schemas.get(issued.name), value);
            if (key !== undefined) return runOptions.onCall({ ...issued, args: { [key]: value } });
          }
          runOptions.onCall(issued);
        },
        onIdle(seq, issued) {
          lastIdleSeq = seq;
          lastIdleIssued = issued;
          stateVersion++;
          runOptions.onIdle?.(seq, issued);
          scheduleBarrierCheck();
        },
      });
      return {
        get result() {
          return innerRun.result;
        },
        get finished() {
          return innerRun.finished;
        },
        deliver(seq, now, id, outcome) {
          clearFallbackTimer();
          unansweredCalls.delete(id);
          deliveredSeq = Math.max(deliveredSeq, seq);
          stateVersion++;
          if (outcome.ok && globalCallIds.has(id)) {
            try {
              innerRun.deliver(seq, now, id, {
                ok: true,
                value: hydrateBlob(opts.replayBlobs, Number(api.taskId), "outcome", outcome.value),
              });
            } catch (error) {
              innerRun.deliver(seq, now, id, {
                ok: false,
                message: error instanceof Error ? error.message : String(error),
              });
            }
            return;
          }
          innerRun.deliver(seq, now, id, outcome);
        },
      };
    },
  } as CodemodeSandboxBase;

  const wrappedApi: ToolExecutionApi = {
    ...api,
    async agent(ctx) {
      const agent = await api.agent(ctx);
      if (!namespaces) {
        const declared = namespacesOf(agent.extensions);
        // V2-L89. Persist the random key in the same task snapshot (no extra
        // memo writes, V2-L78). A null key cannot name a tool. Older parked
        // scripts have no such entry and keep their original globals on replay.
        const pairs: ([string, string | null] | [null, number[]])[] = [[null, newCryptoSeed()]];
        for (const { name, parameters } of agent.callable) {
          schemas.set(name, parameters);
          // V2-L105: Pi uses the last provider of a name. A custom bash can shadow coding-tools.
          if (name === "bash") {
            builtinBash = agent.extensions.findLast(ext => ext.tools?.some(tool => tool.name === name))?.name === "coding-tools";
          }
          const namespace = declared.get(name)?.name;
          if (namespace) pairs.push([name, namespace]);
        }
        // V2-L78. Schemas can change while parked. Recover only the key of each
        // prior call from its original input (live slots may contain repaired
        // arguments). Pi still compares the replayed value and tool name.
        const live = liveWatch?.value ?? await api.snapshot(LiveDoc, api.conversationId, ctx);
        for (const slot of live?.nestedTools ?? []) {
          if (slot.parentTaskId !== api.taskId) continue;
          const input = (await api.getTask(slot.taskId, ctx))?.input as ToolTaskInput | undefined;
          if (input?.kind !== "nested") continue;
          const id = parseVmCallId(input.key);
          if (id === undefined) continue;
          const args = input.call.arguments;
          const keys = args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args) : [];
          replayKeys.set(id, keys.length === 1 ? keys[0] : undefined);
        }
        // V2-L64: snapshot model-only MCP names for diagnostics, never as nested calls.
        for (const { name, callers } of agent.tools) {
          if (callers && !callers.includes("tools") && declared.get(name)?.name === "mcp") pairs.push([name, null]);
        }
        namespaces = new Map();
        const saved = await api.memo<typeof pairs>("codemode.namespaces", ctx);
        if (saved) {
          // Pi restores the old globals and checks call IDs and arguments. Replay
          // just the recorded __decode calls, then decode new responses locally.
          const journal = await api.snapshot(CodemodeJournalReadDoc, api.taskId, ctx);
          replayDecodes = journal?.entries.filter(e => e.global?.name === "__decode").length ?? 0;
        }
        for (const [name, namespace] of saved ?? await api.memo("codemode.namespaces", pairs, ctx)) {
          if (name === null) cryptoSeed = namespace;
          else if (namespace === null) directMcp.push(name);
          else namespaces.set(name, namespace);
        }
      }
      return agent;
    },
    commit(change, commitContext, commitOptions) {
      inFlightCommits++;
      stateVersion++;
      const promise = api.commit(change, commitContext, commitOptions);
      pendingCommits.add(promise);
      return promise.finally(() => {
        pendingCommits.delete(promise);
        inFlightCommits--;
        stateVersion++;
        if (inFlightCommits === 0) scheduleBarrierCheck();
      });
    },
    executeTool: ((name, toolArgs, callContext, execOpts) => {
      if (execOpts?.wait === false) {
        return api.executeTool(name, toolArgs, callContext, execOpts);
      }
      return (async () => {
        const vmCallId = parseVmCallId(execOpts?.key);
        // Already admitted calls must still go through Pi's replay identity check.
        if ((vmCallId === undefined || !replayKeys.has(vmCallId)) &&
            Buffer.byteLength(JSON.stringify(toolArgs)) > MAX_NESTED_ARGUMENT_BYTES) {
          // A thrown admission error means replay divergence to Pi. Return a
          // tool error the script can catch without logging the arguments.
          return {
            isError: true,
            diagnostics: [{
              severity: "error", code: "arguments_too_large",
              message: `Tool arguments exceed the SQLite checkpoint limit of ${MAX_NESTED_ARGUMENT_BYTES.toLocaleString("en-US")} bytes of JSON. Send smaller chunks or pass a file path.`,
            }],
          };
        }
        // V2-L108. Pi keeps every nested call's arguments in pi.live until this
        // script finishes. Count each VM call once so replay does not double-charge.
        if (vmCallId === undefined || !countedNested.has(vmCallId)) {
          const next = jsonBytes(toolArgs);
          const replayed = vmCallId !== undefined && replayKeys.has(vmCallId);
          if (!replayed && nestedArgBytes + next > CODEMODE_NESTED_ARGS_BUDGET_BYTES) {
            return {
              isError: true,
              diagnostics: [{
                severity: "error", code: "arguments_too_large",
                message: nestedArgsBudgetMessage(nestedArgBytes, next),
              }],
            };
          }
          nestedArgBytes += next;
          if (vmCallId !== undefined) countedNested.add(vmCallId);
        }
        pendingAdmissions++;
        stateVersion++;
        let nested;
        try {
          // Admit with the outer context so aborting innerController only cancels our waiter.
          nested = await api.executeTool(name, toolArgs, context, { ...execOpts, wait: false });
        } finally {
          pendingAdmissions--;
          stateVersion++;
        }
        if (!liveWatchAttached) attachLiveWatch();
        if (vmCallId !== undefined) {
          activeNested.set(vmCallId, { taskId: nested.taskId, toolName: name, startedAt: api.now() });
          stateVersion++;
          scheduleBarrierCheck();
        }
        try {
          const result = await nested.result(callContext);
          for (const note of result.diagnostics) {
            if (note.code === "child_wait" || note.code === "child_preview") childNotes.set(note.message, note);
          }
          const details = result.details;
          if (!result.isError && result.structuredOutput === "" && details && typeof details === "object" &&
              "camelRunNestedText" in details && typeof details.camelRunNestedText === "string") {
            return { ...result, structuredOutput: details.camelRunNestedText, details: details.original };
          }
          return result;
        } finally {
          if (vmCallId !== undefined) {
            activeNested.delete(vmCallId);
            stateVersion++;
          }
        }
      })();
    }) as ToolExecutionApi["executeTool"],
  };

  attachLiveWatch();
  await liveWatchPromise;

  // Timer calls use the same journal and active deadline as other globals.
  // Clearing a wait must settle it too, or the park barrier stays blocked.
  const timers = new Map<number, () => void>();
  const timer: CodemodeGlobal = {
    name: "__timer",
    async execute(args) {
      const { id, ms } = args as { id: number; ms?: number };
      if (!Number.isSafeInteger(id)) throw new TypeError("Invalid timer id");
      timers.get(id)?.();
      if (finished || ms === undefined) return undefined;
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(handle);
          timers.delete(id);
          resolve();
        };
        const handle = setTimeout(done, Math.min(ms, remainingActiveMs));
        timers.set(id, done);
      });
      return undefined;
    },
  };
  const replayGlobals = [...(opts.baseToolOptions.globals ?? []), timer].map((global) => ({
    ...global,
    async execute(args: unknown, execApi: ToolExecutionApi, execContext: Context) {
      const callId = takeGlobalId(global.name, args);
      const realArgs = spillEnabled && callId !== undefined
        ? hydrateBlob(opts.replayBlobs, Number(api.taskId), "args", args)
        : args;
      const value = await global.execute(realArgs, execApi, execContext);
      if (!spillEnabled || callId === undefined) return value;
      return spillIfLarge(opts.replayBlobs, Number(api.taskId), callId, "outcome", value) as typeof value;
    },
  }));
  const baseTool = createCodemodeTool({ sandbox: instrumentedSandbox, ...opts.baseToolOptions,
    globals: replayGlobals });
  try {
    const result = await baseTool.execute(sanitizedArgs, wrappedApi, innerContext);
    return finish(result);
  } catch (error) {
    // Test signal.aborted (not error instanceof) because in-flight call rejection can throw first.
    if (context.abortSignal?.aborted || !innerController.signal.aborted || (!parked && !timedOut)) {
      throw error;
    }
    if (pendingCommits.size > 0) {
      await Promise.allSettled(pendingCommits);
    }
    // A divergence or fingerprint mismatch that wrote CodemodeRunDoc.result must return that result, not park.
    const runDoc = await api.snapshot(CodemodeRunReadDoc, api.taskId, context);
    if (runDoc?.result !== undefined) {
      const decidedResult = runDoc.result as unknown as ToolExecutionResult;
      return finish(decidedResult);
    }
    if (timedOut) {
      return finish(activeTimeoutResult(effectiveMaxActiveMs));
    }
    if (parkedTaskIds.length === 0) {
      throw error;
    }
    const activeMs = priorActiveMs + Math.max(0, api.now() - attemptStartedAt);
    if (activeMs >= effectiveMaxActiveMs) {
      return finish(activeTimeoutResult(effectiveMaxActiveMs));
    }
    return {
      kind: "wait",
      on: parkedTaskIds,
      policy: "any",
      checkpoint: { activeMs },
    };
  } finally {
    finished = true;
    clearTimeout(activeTimer);
    for (const cancel of timers.values()) cancel();
    clearFallbackTimer();
    // Release unread pages even if QuickJS could not decode __get or called it directly.
    innerController.abort();
    watchController.abort();
    await liveWatchPromise;
    await liveWatch?.stop().catch(() => {});
    await barrierInFlight?.catch(() => {});
    // Parked scripts resume by replaying spilled pages. Drop them only when the script ends.
    if (!parked) opts.replayBlobs.deleteTask(Number(api.taskId));
  }
}

/**
 * The model is told only about tools it has. pi's `codemode` section renders whenever the extension is selected, and
 * lists every selected extension's namespace "also before it has any tools" (pi-durable `Extension.namespace`). Every
 * camelRun agent selects every installed extension, so an agent without the codemode tool, or with no tools at all,
 * read "Tools scripts can call (`await tools.<name>(args)`)" followed by `## coding` ("run bash commands"), `## repo`,
 * `## browser`, `## delegate` and `## skills`, and models answered with made-up `await tools.coding({cmd: ...})` calls.
 *
 * Gated: the section renders only when the request offers the codemode tool, and then names only the namespaces with
 * at least one tool a script can call (including deferred tools found via `api()`).
 */
export function gateCodemodeSection<T extends PromptSection>(
  section: T,
  getGlobals: () => readonly CodemodeGlobal[] = () => [],
): T {
  return {
    ...section,
    async render(input: PromptInput, context: Parameters<PromptSection["render"]>[1]) {
      if (!input.agent.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME)) return undefined;
      const callable = new Set(input.agent.callable.map((tool) => tool.name));
      const extensions = input.agent.extensions.map((ext) =>
        ext.namespace !== undefined && !(ext.tools ?? []).some((tool) => callable.has(tool.name))
          ? { ...ext, namespace: undefined }
          : ext,
      );
      const rendered = await section.render({ ...input, agent: { ...input.agent, extensions } }, context);
      const globals = getGlobals();
      const reference = globals.some(g => g.name === "camelrun.decide")
        ? DECIDE_DOC + (callable.has("run_workflow") ? WORKFLOW_ALIAS : "")
        : undefined;
      const extraction = globals.some(g => g.name === "camelrun.extract");
      const files = callable.has("write") && globals.some(g => g.name === "fs.writeFile");
      const web = webInstructions(callable, globals.some(g => g.name === "__get"), files);
      const mcp = extensions.some(ext => ext.namespace?.name === "mcp") &&
        'Use await api("mcp") to list MCP tools. Call tools.<name>(args) with the exact registered name. Do not guess a prefix. MCP JSON results are already parsed. Other text stays a string.';
      const reads = callable.has("read") && callable.has("list_files") &&
        'Use await fs.stat(path) for type and size. Missing file? Check await fs.readdir(parent) (root: "") or await tools.list_files({path: parent, recursive: false, at}) for the same revision.';
      const writes = files && "fs.writeFile(path, content) and tools.write({path, content}) accept string, Uint8Array or ArrayBuffer. Use await fs.unlink(path) or await fs.mkdir(path) (repo directories appear with their first file). Await writes to a writable workspace path (/tmp is ephemeral scratch shared with bash while the VM runs; save persistent files under /workspace). For approval use tools.write with text.";
      const children = ["delegate", "spawn_agent", "wait_agent", "map_agents", "run_agents", "run_workflow"].some(name => callable.has(name))
        && 'New workers inherit the host repo on refs/heads/sub/<slug> by default (branch: "none" opts out). After spawn_agent, keep working in parallel. Call wait_agent before reading or merging. Repeat on timedOut. Once completed, re-read at headCommit. Where supported, collect copies matches by blob hash to collected/<child>/... or collectTo before ephemeral cleanup.';
      if (!extraction && !reference && !web && !mcp && !reads && !writes && !children) return rendered;
      return [rendered, mcp, reads, writes, web, children, extraction && EXTRACT_DOC, reference].filter(Boolean).join("\n\n");
    },
  };
}
