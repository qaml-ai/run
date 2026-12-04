import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  GenerationTask,
  hook,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Page,
  type UserInput,
} from "@earendil-works/pi-durable";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { domainFailure, unwrapDomainError } from "../effect/errors.ts";

/**
 * Deterministic output grader: the first "outcome" grader of a run.
 *
 * When a run carries an `outputSchema`, the agent's final answer is validated against it (JSON parse + JSON Schema).
 * An invalid answer is sent back to the model together with the validation errors, up to `maxRetries` times, as an
 * ordinary `onYield` continuation of the same run (pi-durable `GenerationHooks.onYield` hook tasks). Retries are
 * normal generations, so billing, agent time and spend limits apply to them unchanged, and a user message queued
 * meanwhile wins over the continuation (pi-durable semantics).
 *
 * The deterministic grader needs no task: the `onYield` hook receives the answer, validates it in memory and returns
 * `{ continue }` itself, so a graded run writes no extra durable rows beyond the correction message. The retry count
 * is derived from the transcript (correction inputs carry `CORRECTION_MARKER`), so nothing is stored or replayed.
 *
 * Extension point for later graders (e.g. an LLM rubric): add a `defineTask` and return `{ tasks }` from `onYield`
 * when `gradeAnswer` passes (or alongside it); pi-durable runs requested tasks as children of the generation and
 * takes the first, in creation order, that completes with `{ continue }`.
 */

/**
 * Corrective retries allowed per run when `outputSchemaRetries` is not given. Zero: retries are opt-in, so runs that
 * already send `outputSchema` keep their behavior and cost (graded and flagged, never re-asked).
 */
export const DEFAULT_OUTPUT_SCHEMA_RETRIES = 0;
/** Upper bound for `outputSchemaRetries`: every retry is a full model generation. */
export const MAX_OUTPUT_SCHEMA_RETRIES = 5;

const MAX_REPORTED_ERRORS = 10;
const MAX_ERROR_CHARS = 200;
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export type OutputGradeStatus = "valid" | "invalid" | "unchecked";

/** How the run's final answer fared against its `outputSchema`; surfaced on `RunRecord.outputGrade`. */
export interface OutputGrade {
  /** `valid`: matches. `invalid`: does not (after all retries). `unchecked`: the schema itself could not be compiled. */
  status: OutputGradeStatus;
  /** Answers graded so far, including the final one (retries + 1). */
  attempts: number;
  /** Corrective retries actually spent. */
  retries: number;
  /** Corrective retries allowed for this run. */
  maxRetries: number;
  /** Validation errors of the final answer; empty when valid. */
  errors: string[];
}

export function normalizeOutputSchemaRetries(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_OUTPUT_SCHEMA_RETRIES;
  return Math.min(MAX_OUTPUT_SCHEMA_RETRIES, Math.max(0, Math.trunc(value)));
}

/** Parses a model answer as JSON, accepting one fenced code block. */
export function parseStructuredAnswer(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  const direct = decodeAnswer(trimmed);
  if (Option.isSome(direct)) return { ok: true, value: direct.value };
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const decoded = fenced?.[1] ? decodeAnswer(fenced[1].trim()) : Option.none();
  return Option.isSome(decoded) ? { ok: true, value: decoded.value } : { ok: false };
}

/** Pure, deterministic check of one candidate answer. Never throws. */
export function gradeAnswer(
  text: string,
  schema: Record<string, unknown>,
): { status: OutputGradeStatus; errors: string[] } {
  let validator: ReturnType<typeof compile>;
  try {
    validator = compile(schema as JsonSchema);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: "unchecked", errors: [clip(`outputSchema could not be compiled: ${reason}`)] };
  }
  const parsed = parseStructuredAnswer(text);
  if (!parsed.ok) {
    return { status: "invalid", errors: ["the answer is not valid JSON (reply with a single JSON value only)"] };
  }
  const result = validator.validate(parsed.value);
  if (result.ok) return { status: "valid", errors: [] };
  const errors = result.errors.slice(0, MAX_REPORTED_ERRORS).map((e) => clip(`${e.path || "(root)"}: ${e.message}`));
  if (result.errors.length > MAX_REPORTED_ERRORS) {
    errors.push(`... and ${result.errors.length - MAX_REPORTED_ERRORS} more`);
  }
  return { status: "invalid", errors };
}

/** Builds the run's final grade from the final answer and the durable retry count. */
export function buildOutputGrade(
  text: string,
  schema: Record<string, unknown>,
  retries: number,
  maxRetries: number,
): OutputGrade {
  const { status, errors } = gradeAnswer(text, schema);
  return { status, attempts: retries + 1, retries, maxRetries, errors };
}

function clip(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}...` : text;
}

function correctionMessage(errors: string[], retry: number, maxRetries: number): string {
  return [
    `${CORRECTION_MARKER} Your last answer does not satisfy the required output schema (correction ${retry} of ${maxRetries}).`,
    "Problems:",
    ...errors.map((e) => `- ${e}`),
    "Answer again with ONLY the corrected JSON value that matches the schema, with no other text.",
  ].join("\n");
}

/** Prefix of every correction input; how retries are recognised in the transcript. */
export const CORRECTION_MARKER = "[output grader]";

/** Reads entries newest first, as `HookApi.entries` and `ConversationHandle.entries` do. */
export type DescendingEntryReader = (
  query: { order: "descending"; maxEntryId?: EntryId },
  limit: number,
  cursor: Cursor | undefined,
) => Promise<Page<EntryRecord, Cursor>>;

const SCAN_PAGE = 32;
const SCAN_MAX_PAGES = 16;

/** Preserve structured Worker errors thrown by the callbacks a grader invokes. */
export async function graderCall<A>(run: () => A | Promise<A>): Promise<A> {
  try {
    return await run();
  } catch (error) {
    throw unwrapDomainError(domainFailure(error));
  }
}

/** Visits bounded transcript pages newest first, stopping as soon as a visitor reaches its boundary. */
export async function scanRecentEntries(
  read: DescendingEntryReader,
  maxPages: number,
  visit: (entry: EntryRecord) => boolean,
  maxEntryId?: EntryId,
): Promise<void> {
  const query = { order: "descending" as const, ...(maxEntryId === undefined ? {} : { maxEntryId }) };
  let cursor: Cursor | undefined;
  for (let pages = 0; pages < maxPages; pages++) {
    const page = await graderCall(() => read(query, SCAN_PAGE, cursor));
    for (const entry of page.items) {
      if (!visit(entry)) return;
    }
    if (!page.next) return;
    cursor = page.next;
  }
}

function userText(entry: EntryRecord): string | null {
  const message = entry.model?.[0];
  if (message?.role !== "user") return null;
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * Corrective retries already spent in the current run: the correction inputs between the newest entry (at or below
 * `maxEntryId`) and the user input that started the run. Any other user input (the prompt, a steer) ends the scan,
 * so a new user message restarts the budget. `marker` is the prefix counted (the outcome grader counts its own). Pure function of the committed transcript, so a hook that runs again
 * after a crash or reopen sees the same count: a retry is neither counted twice nor skipped.
 */
export async function countCorrections(
  read: DescendingEntryReader,
  maxEntryId?: EntryId,
  marker = CORRECTION_MARKER,
): Promise<number> {
  let count = 0;
  await scanRecentEntries(read, SCAN_MAX_PAGES, (entry) => {
    const text = userText(entry);
    if (text === null) return true;
    if (!text.startsWith(marker)) return false;
    count++;
    return true;
  }, maxEntryId);
  return count;
}

/** What the host tells the grader about the active run. `null`: not graded (no `outputSchema`). */
export interface OutputGradingConfig {
  schema: Record<string, unknown>;
  maxRetries: number;
}

export interface OutputGradedEvent {
  /** 1-based index of the answer graded. */
  attempt: number;
  status: OutputGradeStatus;
  errors: string[];
  /** The answer was sent back to the model. */
  retrying: boolean;
  retries: number;
  maxRetries: number;
}

export interface CamelRunOutputGraderOptions {
  getGradingConfig: () => OutputGradingConfig | null | undefined;
  /** Called when an invalid answer is sent back (best effort; settlement records the final grade). */
  onGraded?: (event: OutputGradedEvent) => void | Promise<void>;
}

/**
 * The one place that depends on the shape of `onYield` hook results.
 *
 * pi-durable 1.6.1+ tags hook results: `{ kind: "continue", continue }` (requesting tasks would be
 * `{ kind: "tasks", tasks }`).
 */
function yieldContinue(input: UserInput): { readonly kind: "continue"; readonly continue: UserInput } {
  return { kind: "continue", continue: input };
}

export function createCamelRunOutputGraderExtension(options: CamelRunOutputGraderOptions): Extension {
  return defineExtension({
    name: "camelrun-output-grader",
    hooks: [
      hook(GenerationTask, {
        async onYield(answer, api, context: Context) {
          const cfg = options.getGradingConfig();
          if (!cfg || cfg.maxRetries <= 0) return undefined;
          const text = answer.content.map((part) => (part.type === "text" ? part.text : "")).join("");
          const graded = gradeAnswer(text, cfg.schema);
          if (graded.status !== "invalid") return undefined;
          const spent = await countCorrections((query, limit, cursor) => api.entries(query, limit, cursor, context));
          if (spent >= cfg.maxRetries) return undefined; // retries spent: the answer stands, flagged at settlement
          const retry = spent + 1;
          const notify = options.onGraded?.({
            attempt: retry,
            status: graded.status,
            errors: graded.errors,
            retrying: true,
            retries: retry,
            maxRetries: cfg.maxRetries,
          });
          await Promise.resolve(notify).catch(() => {});
          return yieldContinue(correctionMessage(graded.errors, retry, cfg.maxRetries));
        },
      }),
    ],
  });
}
