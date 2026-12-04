/**
 * `POST /v2/import/langgraph`: copy a tenant's LangGraph Agent Server / LangSmith Deployment data into camelRun.
 *
 * The caller's camelRun tenant key authorizes every write: the importer calls the public `/v2` routes in-process
 * with the caller's own `Authorization` header, so tenant isolation, scopes, quotas and abuse controls are exactly
 * those of the API. The source API key is used for the source reads of this one request and is never stored,
 * logged or echoed (the report is scrubbed of it before it is returned).
 *
 * Reads: /assistants/search (+ /assistants/:id/schemas per graph), /threads/search, /threads/:id/state,
 * /threads/:id/history, /store/namespaces, /store/items/search, /runs/crons/search.
 * Writes: definitions (assistants and their subagents), one keyed agent + repo per thread (history through
 * import-history, files and TODOS.md into the repo), a `langgraph-store` repo (one JSON file per namespace) and
 * agent schedules (crons).
 */

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { domainFailure, legacy, runLegacy } from "../../api/support.ts";
import { authenticateRequest, assertTenantScope } from "../../auth.ts";
import { EgressHttpClient } from "../../effect/egress.ts";
import { BadRequestError, ForbiddenError, fromApiError, isDomainError, PayloadTooLargeError, type DomainError } from "../../effect/errors.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import { ApiError, type BuiltinSuite, type Env } from "../../types.ts";
import { decodeJsonObject } from "../request.ts";
import { isObject as isObj, isString, nonBlankString, type Json as Obj } from "../schema.ts";
import { AgentServerClient } from "./remote.ts";
import {
  cronPrompt,
  LIMITS,
  slugPart,
  stateSchemaVerdict,
  storeFilePath,
  todosMarkdown,
  translateAssistant,
  translateFiles,
  translateMessages,
  type DefinitionPlan,
  type RepoPut,
  type ReportNote,
} from "./translate.ts";

export type Dispatch = (request: Request) => Promise<Response>;

const MAX_BODY_BYTES = 64 * 1024;
const MAX_SOURCE_REQUESTS = 600;
const MAX_ASSISTANTS = 200;
const MAX_NAMESPACES = 1_000;
const MAX_CRONS = 500;
const PAGE = 100;
const WRITE_BATCH_BYTES = 4 * 1024 * 1024;
const STORE_REPO_NAME = "langgraph-store";
/**
 * One TenantDO compat document per imported thread, keyed by its agent key: what the importer has written for it.
 * A rerun reads it before it touches the agent or its repo, so a finished thread is never written again (workspace
 * edits made after the import stay) and an interrupted one resumes with only the steps it has not done.
 */
const THREAD_LEDGER_NS = "lg.thread_imports";

interface ThreadLedger {
  threadId: string;
  agentKey: string;
  definition: string;
  repoId: string | null;
  /** PUT /v2/agents/:key done. */
  agent: boolean;
  /** Every file batch written, and the repo commit after the last one. */
  filesWritten: boolean;
  filesCommit: string | null;
  /** import-history done (or the thread had no messages). */
  history: boolean;
  messages: number;
  files: number;
  todos: boolean;
  completedAt: number | null;
}

interface ImportOptions {
  url: string;
  apiKey: string;
  dryRun: boolean;
  prefix: string;
  threadLimit: number;
  threadOffset: number;
  include: { assistants: boolean; threads: boolean; store: boolean; crons: boolean };
  modelMap: Record<string, string>;
  defaultModel?: string;
  builtins: BuiltinSuite[];
}

const invalid = (message: string) => new BadRequestError({ code: "invalid_request", message });
const isPrefix = Schema.is(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,23}$/)));

function parseOptions(raw: Obj): ImportOptions {
  const url = nonBlankString(raw.url);
  const apiKey = raw.apiKey ?? raw.api_key;
  if (!url) throw invalid("`url` (the Agent Server URL) is required");
  if (!isString(apiKey) || !apiKey.trim() || apiKey.length > 4096) {
    throw invalid("`apiKey` (the LangSmith / Agent Server API key) is required");
  }
  const prefix = raw.prefix === undefined ? "lg-" : raw.prefix;
  if (!isPrefix(prefix)) {
    throw invalid("`prefix` must be 1-24 lowercase letters, digits, '-' or '_'");
  }
  const threads = isObj(raw.threads) ? raw.threads : {};
  const threadLimit = threads.limit === undefined ? 25 : Number(threads.limit);
  const threadOffset = threads.offset === undefined ? 0 : Number(threads.offset);
  if (!Number.isInteger(threadLimit) || threadLimit < 0 || threadLimit > 100) {
    throw invalid("`threads.limit` must be an integer from 0 to 100");
  }
  if (!Number.isInteger(threadOffset) || threadOffset < 0) {
    throw invalid("`threads.offset` must be a non-negative integer");
  }
  const include = isObj(raw.include) ? raw.include : {};
  const flag = (k: string, dflt: boolean) => (include[k] === undefined ? dflt : include[k] === true);
  // Store and crons are tenant-wide, so by default they come with the first page of threads only.
  const firstPage = threadOffset === 0;
  const modelMap: Record<string, string> = {};
  if (isObj(raw.modelMap)) {
    for (const [name, model] of Object.entries(raw.modelMap)) {
      const id = nonBlankString(model);
      if (id) modelMap[name] = id;
    }
  }
  const builtins = Array.isArray(raw.builtins) ? raw.builtins.filter((b): b is BuiltinSuite => isString(b)) : [];
  return {
    url,
    apiKey: apiKey.trim(),
    dryRun: raw.dryRun === true || raw.dry_run === true,
    prefix,
    threadLimit,
    threadOffset,
    include: {
      assistants: flag("assistants", true),
      threads: flag("threads", true),
      store: flag("store", firstPage),
      crons: flag("crons", firstPage),
    },
    modelMap,
    defaultModel: nonBlankString(raw.defaultModel),
    builtins,
  };
}

/**
 * Notes about code and settings that need the customer's hands go to `actionRequired`; the rest to `notImported`.
 * `interrupt_on` is imported as `approvalRequired`, so its notes (what an approval cannot do) are `notImported`.
 */
const ACTION_KINDS = new Set<ReportNote["kind"]>(["tool", "skill", "graph"]);

interface Report {
  dryRun: boolean;
  source: { origin: string; requests: number };
  imported: {
    definitions: Array<{ assistantId: string; graphId: string; slug: string; subagents: string[] }>;
    agents: Array<{ threadId: string; agentKey: string; definition: string; repoId: string | null; messages: number; files: number; todos: boolean; status: "imported" | "already_imported" | "planned" }>;
    store: { repoId: string | null; namespaces: number; items: number; files: string[] } | null;
    schedules: Array<{ cronId: string; agentKey: string; scheduleId: string; cron: string }>;
  };
  notImported: ReportNote[];
  actionRequired: ReportNote[];
  next: { threads: { offset: number } } | null;
  notes: string[];
}

export async function handleLanggraphImport(req: Request, env: Env, dispatch: Dispatch): Promise<Response> {
  return runLegacy(handleLanggraphImportEffect(req, env, dispatch).pipe(Effect.provide(EgressHttpClient.layer)));
}

const handleLanggraphImportEffect = Effect.fn("LangGraph.import")(function*(req: Request, env: Env, dispatch: Dispatch) {
  const auth = yield* legacy(() => authenticateRequest(env, req));
  if (auth.kind !== "tenant") {
    return yield* new ForbiddenError({ code: "forbidden", message: "The LangGraph importer needs a tenant API key (cr_live_...)" });
  }
  yield* Effect.try({ try: () => assertTenantScope(auth), catch: domainFailure });
  const tenant = getTenantStub(env, auth.tenantId);
  const readLedger = Effect.fn("LangGraph.readLedger")(function*(agentKey: string) {
    const doc = yield* legacy(() => tenant.compatGet(THREAD_LEDGER_NS, agentKey));
    return (doc as ThreadLedger | null) ?? null;
  });
  const saveLedger = Effect.fn("LangGraph.saveLedger")(function*(ledger: ThreadLedger) {
    yield* legacy(() => tenant.compatPut(THREAD_LEDGER_NS, ledger.agentKey, ledger as unknown as Record<string, unknown>));
  });
  const authorization = req.headers.get("authorization") ?? "";

  const tooLarge = () => new PayloadTooLargeError({ code: "request_too_large", message: `The request body is limited to ${MAX_BODY_BYTES} bytes` });
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return yield* tooLarge();
  const text = yield* legacy(() => req.text());
  if (text.length > MAX_BODY_BYTES) return yield* tooLarge();
  const raw = yield* decodeJsonObject(text, () => invalid("Request body must be JSON"),
    () => invalid("Request body must be a JSON object"));
  const opts = yield* Effect.try({ try: () => parseOptions(raw), catch: domainFailure });
  const source = yield* Effect.try({ try: () => new AgentServerClient(opts.url, opts.apiKey, env, MAX_SOURCE_REQUESTS), catch: domainFailure });

  const api = Effect.fn("LangGraph.dispatch")(function*(method: string, path: string, body?: unknown) {
    const res = yield* legacy(() => dispatch(
      new Request(new URL(path, req.url), {
        method,
        headers: { authorization, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    ));
    const json = (yield* legacy(() => res.json()).pipe(Effect.orElseSucceed(() => ({})))) as Obj;
    return { status: res.status, json };
  });
  const apiOk = Effect.fn("LangGraph.dispatchOk")(function*(method: string, path: string, body?: unknown) {
    const out = yield* api(method, path, body);
    if (out.status >= 400) {
      const err = isObj(out.json.error) ? out.json.error : {};
      return yield* fromApiError(new ApiError(out.status, String(err.code ?? "import_write_failed"), `${method} ${path.split("?")[0]}: ${String(err.message ?? out.status)}`));
    }
    return out.json;
  });

  const report: Report = {
    dryRun: opts.dryRun,
    source: { origin: source.origin, requests: 0 },
    imported: { definitions: [], agents: [], store: null, schedules: [] },
    notImported: [],
    actionRequired: [],
    next: null,
    notes: [
      "camelRun runs its own agent loop: LangGraph graph code, middleware and Python tools are not imported.",
      "camelRun's sandbox (the bash builtin) has no egress allowlist: commands can reach the public internet.",
    ],
  };
  const note = (n: ReportNote) => (ACTION_KINDS.has(n.kind) ? report.actionRequired : report.notImported).push(n);
  const errorText = (error: unknown) => source.scrub(error instanceof Error ? error.message : String(error)).slice(0, 300);
  const budgetExhausted = (error: unknown) => isDomainError(error) && error.code === "import_budget_exhausted";

  const paginate = Effect.fn("LangGraph.paginate")(function*(path: string, body: Obj, cap: number) {
    const out: Obj[] = [];
    for (let offset = 0; out.length < cap; offset += PAGE) {
      const page = yield* source.requestEffect<unknown>("POST", path, { ...body, limit: PAGE, offset });
      const rows = Array.isArray(page) ? page : isObj(page) && Array.isArray(page.items) ? page.items : [];
      for (const row of rows) if (isObj(row) && out.length < cap) out.push(row);
      if (rows.length < PAGE) break;
    }
    return out;
  });

  const importAll = Effect.gen(function*() {
    // ---- Assistants -> definitions ----
    const plans = new Map<string, DefinitionPlan & { graphId: string }>();
    const blockedGraphs = new Map<string, string>();
    const skippedAssistants = new Set<string>();
    const translateOpts = { prefix: opts.prefix, modelMap: opts.modelMap, defaultModel: opts.defaultModel, extraBuiltins: opts.builtins };
    if (opts.include.assistants || opts.include.threads || opts.include.crons) {
      const assistants = yield* paginate("/assistants/search", {}, MAX_ASSISTANTS);
      const verdicts = new Map<string, ReturnType<typeof stateSchemaVerdict>>();
      for (const assistant of assistants) {
        const assistantId = isString(assistant.assistant_id) ? assistant.assistant_id : "";
        const graphId = isString(assistant.graph_id) ? assistant.graph_id : "unknown";
        if (!assistantId) continue;
        if (!verdicts.has(graphId)) {
          let verdict: ReturnType<typeof stateSchemaVerdict> = { importable: true, extraKeys: [] };
          const schema = yield* Effect.exit(source.requestEffect("GET", `/assistants/${encodeURIComponent(assistantId)}/schemas`).pipe(
            Effect.map(stateSchemaVerdict),
          ));
          if (Exit.isSuccess(schema)) {
            verdict = schema.value;
          } else {
            const error = Cause.squash(schema.cause);
            if (budgetExhausted(error)) return yield* Effect.failCause(schema.cause);
            note({ kind: "graph", id: graphId, reason: `state schema unavailable (${errorText(error)}); imported as a Deep Agent` });
          }
          verdicts.set(graphId, verdict);
          note({ kind: "graph", id: graphId, reason: "graph code is not imported: camelRun runs the agent loop from the definition (model, instructions, builtins, MCP servers, skills)" });
          if (!verdict.importable) {
            blockedGraphs.set(graphId, "its state schema has no `messages` channel, so it is not a Deep Agent");
            note({ kind: "state", id: graphId, reason: "not a Deep Agent state schema (no `messages`): its assistants, threads and crons are not imported" });
          } else if (verdict.extraKeys.length) {
            note({ kind: "state", id: graphId, reason: `custom state keys are not imported: ${verdict.extraKeys.slice(0, 20).join(", ")}` });
          }
        }
        if (blockedGraphs.has(graphId)) {
          skippedAssistants.add(assistantId);
          continue;
        }
        const plan = translateAssistant(assistant, translateOpts);
        if (plan.modelMissing) {
          // Never left to the runtime's default model: the caller chooses one.
          note({ kind: "assistant", id: assistantId, reason: "langgraph_model_missing: the assistant names no model; pass modelMap or defaultModel. It, its threads and crons are not imported" });
          skippedAssistants.add(assistantId);
          continue;
        }
        plans.set(assistantId, { ...plan, graphId });
        for (const n of plan.notes) note(n);
        if (opts.include.assistants && !opts.dryRun) {
          for (const sub of plan.subagents) yield* apiOk("PUT", `/v2/definitions/${encodeURIComponent(sub.slug)}`, sub.config);
          yield* apiOk("PUT", `/v2/definitions/${encodeURIComponent(plan.slug)}`, plan.config);
        }
        if (opts.include.assistants) {
          report.imported.definitions.push({ assistantId, graphId, slug: plan.slug, subagents: plan.subagents.map((s) => s.slug) });
        }
      }
    }

    let defaultPlan: DefinitionPlan | null = null;
    const definitionFor = Effect.fn("LangGraph.definitionFor")(function*(assistantId: string | undefined) {
      const plan = assistantId ? plans.get(assistantId) : undefined;
      if (plan) {
        if (!opts.include.assistants && !opts.dryRun) yield* apiOk("PUT", `/v2/definitions/${encodeURIComponent(plan.slug)}`, plan.config);
        return plan;
      }
      if (!defaultPlan) {
        defaultPlan = translateAssistant({ assistant_id: "default" }, translateOpts);
        if (!opts.dryRun) yield* apiOk("PUT", `/v2/definitions/${encodeURIComponent(defaultPlan.slug)}`, defaultPlan.config);
      }
      return defaultPlan;
    });

    const writeRepo = Effect.fn("LangGraph.writeRepo")(function*(
      repoId: string, puts: RepoPut[], message: string,
    ): Effect.fn.Return<string | null, DomainError> {
      let batch: RepoPut[] = [];
      let bytes = 0;
      let commit: string | null = null;
      const flush = Effect.gen(function*() {
        if (!batch.length) return;
        const out = yield* apiOk("POST", `/v2/repos/${encodeURIComponent(repoId)}/write`, { puts: batch, message, author: "langgraph-import" });
        if (isString(out.commit)) commit = out.commit;
        batch = [];
        bytes = 0;
      });
      for (const put of puts) {
        const size = (put.content ?? put.base64 ?? "").length;
        if (bytes + size > WRITE_BATCH_BYTES) yield* flush;
        batch.push(put);
        bytes += size;
      }
      yield* flush;
      return commit;
    });

    // ---- Threads -> keyed agents ----
    const importedKeys = new Set<string>();
    if (opts.include.threads && opts.threadLimit > 0) {
      const page = yield* source.requestEffect<unknown>("POST", "/threads/search", {
        limit: opts.threadLimit,
        offset: opts.threadOffset,
        sort_by: "created_at",
        sort_order: "asc",
      });
      const threads = (Array.isArray(page) ? page : []).filter(isObj);
      if (threads.length === opts.threadLimit) report.next = { threads: { offset: opts.threadOffset + threads.length } };
      for (let i = 0; i < threads.length; i++) {
        const thread = threads[i]!;
        const threadId = isString(thread.thread_id) ? thread.thread_id.slice(0, 128) : "";
        if (!threadId) continue;
        const imported = yield* Effect.exit(Effect.gen(function*() {
          const agentKey = `${opts.prefix}${slugPart(threadId)}`;
          // A finished thread is reported from its ledger: no source reads, no writes to its agent or repo.
          let done = yield* readLedger(agentKey);
          if (done?.completedAt && done.threadId === threadId && (yield* api("GET", `/v2/agents/${encodeURIComponent(agentKey)}`)).status === 404) {
            // The agent was deleted after its import: the ledger no longer describes anything, so import it again.
            yield* legacy(() => tenant.compatDelete(THREAD_LEDGER_NS, agentKey));
            done = null;
          }
          if (done?.completedAt && done.threadId === threadId) {
            report.imported.agents.push({
              threadId,
              agentKey,
              definition: done.definition,
              repoId: done.repoId,
              messages: done.messages,
              files: done.files,
              todos: done.todos,
              status: "already_imported",
            });
            importedKeys.add(agentKey);
            return;
          }
          if (done && done.threadId !== threadId) {
            note({ kind: "thread", id: threadId, reason: `import failed: its agent key ${agentKey} already holds thread ${done.threadId}; import it with another prefix` });
            return;
          }
          const enc = encodeURIComponent(threadId);
          const state = yield* source.requestEffect<Obj>("GET", `/threads/${enc}/state`);
          const history = yield* source.requestEffect<unknown>("POST", `/threads/${enc}/history`, { limit: 1 });
          const head = Array.isArray(history) && isObj(history[0]) ? history[0] : {};
          const metas = [thread.metadata, state.metadata, head.metadata].filter(isObj);
          const assistantId = metas.map((m) => m.assistant_id).find(isString);
          const graphId = metas.map((m) => m.graph_id).find(isString);
          if (graphId && blockedGraphs.has(graphId)) {
            note({ kind: "thread", id: threadId, reason: `graph '${graphId}': ${blockedGraphs.get(graphId)}` });
            return;
          }
          if (assistantId && skippedAssistants.has(assistantId)) {
            note({ kind: "thread", id: threadId, reason: `its assistant ${assistantId} was not imported (not a Deep Agent graph)` });
            return;
          }
          const values = state.values;
          if (!isObj(values)) {
            note({ kind: "thread", id: threadId, reason: "thread values are not an object with `messages` (not a Deep Agent state)" });
            return;
          }
          const extra = Object.keys(values).filter((k) => !["messages", "todos", "files"].includes(k));
          if (extra.length) note({ kind: "state", id: threadId, reason: `state keys not imported: ${extra.slice(0, 20).join(", ")}` });
          const pending =
            (Array.isArray(state.interrupts) && state.interrupts.length > 0) ||
            (Array.isArray(state.tasks) && state.tasks.some((t) => isObj(t) && Array.isArray(t.interrupts) && t.interrupts.length > 0)) ||
            thread.status === "interrupted";
          if (pending) {
            note({ kind: "thread", id: threadId, reason: "a pending interrupt is not imported: its tool call gets an error result and the agent continues from the next message" });
          }

          const plan = yield* definitionFor(assistantId);
          const { messages, notes: msgNotes } = translateMessages(threadId, values.messages, yield* Clock.currentTimeMillis);
          const { puts, notes: fileNotes } = translateFiles(threadId, values.files, plan.skillSources);
          for (const n of [...msgNotes, ...fileNotes]) note(n);
          const todos = todosMarkdown(values.todos);
          if (todos) puts.push({ path: puts.some((p) => p.path === "TODOS.md") ? ".deepagents/TODOS.md" : "TODOS.md", content: todos });

          const record: Report["imported"]["agents"][number] = {
            threadId,
            agentKey,
            definition: plan.slug,
            repoId: null,
            messages: messages.length,
            files: puts.length,
            todos: Boolean(todos),
            status: "planned",
          };
          if (opts.dryRun) {
            report.imported.agents.push(record);
            importedKeys.add(agentKey);
            return;
          }
          const existing = yield* api("GET", `/v2/agents/${encodeURIComponent(agentKey)}`);
          const existingRepo = existing.status === 200 && isString(existing.json.repoId) ? existing.json.repoId : null;
          const messageCount = existing.status === 200 ? Number(existing.json.messageCount ?? 0) : 0;
          let ledger: ThreadLedger;
          if (done) {
            ledger = done;
          } else if (existingRepo && messageCount > 0) {
            // Imported before this ledger existed (files were written before history then): finished.
            ledger = {
              threadId, agentKey, definition: plan.slug, repoId: existingRepo, agent: true, filesWritten: true, filesCommit: null,
              history: true, messages: messages.length, files: puts.length, todos: Boolean(todos), completedAt: yield* Clock.currentTimeMillis,
            };
            yield* saveLedger(ledger);
            report.imported.agents.push({ ...record, repoId: existingRepo, status: "already_imported" });
            importedKeys.add(agentKey);
            return;
          } else {
            ledger = {
              threadId, agentKey, definition: plan.slug, repoId: existingRepo, agent: false, filesWritten: false, filesCommit: null,
              history: false, messages: messages.length, files: puts.length, todos: Boolean(todos), completedAt: null,
            };
          }
          let wrote = false;
          if (!ledger.repoId) {
            const repo = yield* apiOk("POST", "/v2/repos", { name: `langgraph-${threadId}`.slice(0, 100) });
            ledger.repoId = String(repo.repoId);
            yield* saveLedger(ledger);
            wrote = true;
          }
          const repoId = ledger.repoId;
          if (!ledger.agent) {
            yield* apiOk("PUT", `/v2/agents/${encodeURIComponent(agentKey)}`, { definition: ledger.definition, repoId });
            ledger.agent = true;
            yield* saveLedger(ledger);
            wrote = true;
          }
          if (!ledger.filesWritten) {
            if (puts.length) {
              ledger.filesCommit = yield* writeRepo(repoId, puts, `Import LangGraph thread ${threadId}`);
              wrote = true;
            }
            ledger.filesWritten = true;
            yield* saveLedger(ledger);
          }
          if (!ledger.history) {
            if (messages.length && messageCount === 0) {
              const out = yield* apiOk("POST", `/v2/agents/${encodeURIComponent(agentKey)}/import-history`, { messages, append: false });
              if (out.alreadyImported !== true) wrote = true;
            }
            ledger.history = true;
          }
          ledger.completedAt = yield* Clock.currentTimeMillis;
          yield* saveLedger(ledger);
          report.imported.agents.push({ ...record, definition: ledger.definition, repoId, status: wrote ? "imported" : "already_imported" });
          importedKeys.add(agentKey);
        }));
        if (Exit.isFailure(imported)) {
          const error = Cause.squash(imported.cause);
          if (budgetExhausted(error)) {
            report.next = { threads: { offset: opts.threadOffset + i } };
            note({ kind: "thread", id: threadId, reason: "source request budget reached; call again with `next`" });
            break;
          }
          note({ kind: "thread", id: threadId, reason: `import failed: ${errorText(error)}` });
        }
      }
    }

    // ---- Store -> one JSON file per namespace ----
    if (opts.include.store) {
      const nsPage = yield* source.requestEffect<unknown>("POST", "/store/namespaces", { limit: MAX_NAMESPACES, offset: 0 });
      const namespaces = (Array.isArray(nsPage) ? nsPage : isObj(nsPage) && Array.isArray(nsPage.namespaces) ? nsPage.namespaces : [])
        .filter((ns): ns is string[] => Array.isArray(ns) && ns.every(isString))
        .slice(0, MAX_NAMESPACES);
      const puts: RepoPut[] = [];
      let items = 0;
      let bytes = 0;
      let full = false;
      for (const ns of namespaces) {
        if (full) break;
        const found: Record<string, { value: unknown; created_at?: unknown; updated_at?: unknown }> = {};
        for (let offset = 0; ; offset += PAGE) {
          const res = yield* source.requestEffect<Obj>("POST", "/store/items/search", { namespace_prefix: ns, limit: PAGE, offset });
          const rows = Array.isArray(res.items) ? res.items.filter(isObj) : [];
          for (const item of rows) {
            // A prefix search also returns child namespaces; keep this namespace's own items.
            const itemNs = Array.isArray(item.namespace) ? item.namespace : [];
            if (itemNs.length !== ns.length || itemNs.some((l, j) => l !== ns[j]) || !isString(item.key)) continue;
            const size = JSON.stringify(item.value ?? null).length;
            if (items >= LIMITS.storeItems || bytes + size > LIMITS.storeBytes) {
              full = true;
              break;
            }
            found[item.key] = { value: item.value ?? null, created_at: item.created_at, updated_at: item.updated_at };
            items++;
            bytes += size;
          }
          if (full || rows.length < PAGE) break;
        }
        if (Object.keys(found).length) {
          puts.push({ path: storeFilePath(ns), content: `${JSON.stringify({ namespace: ns, items: found }, null, 2)}\n` });
        }
      }
      if (full) note({ kind: "store", id: "store", reason: `store import stopped at ${LIMITS.storeItems} items or ${LIMITS.storeBytes} bytes` });
      if (namespaces.length) {
        note({ kind: "store", id: "store", reason: "vector indexes, semantic search and item TTLs are not imported; items are plain JSON files" });
      }
      let repoId: string | null = null;
      if (!opts.dryRun && puts.length) {
        const repos = yield* apiOk("GET", "/v2/repos");
        const existing = (Array.isArray(repos.repos) ? repos.repos : []).find((r) => isObj(r) && r.name === STORE_REPO_NAME) as Obj | undefined;
        repoId = existing ? String(existing.repoId) : String((yield* apiOk("POST", "/v2/repos", { name: STORE_REPO_NAME })).repoId);
        yield* writeRepo(repoId, puts, "Import LangGraph store");
      }
      report.imported.store = { repoId, namespaces: puts.length, items, files: puts.map((p) => p.path) };
    }

    // ---- Crons -> schedules ----
    if (opts.include.crons) {
      const crons = yield* paginate("/runs/crons/search", {}, MAX_CRONS);
      for (const cron of crons) {
        const cronId = isString(cron.cron_id) ? cron.cron_id : "";
        if (!cronId) continue;
        const imported = yield* Effect.exit(Effect.gen(function*() {
          const payload = isObj(cron.payload) ? cron.payload : {};
          const prompt = cronPrompt(payload);
          const schedule = isString(cron.schedule) ? cron.schedule.trim() : "";
          if (!prompt || !schedule) {
            note({ kind: "cron", id: cronId, reason: "no schedule or no human message in the cron input" });
            return;
          }
          const assistantId = [cron.assistant_id, payload.assistant_id].find(isString);
          if (assistantId && skippedAssistants.has(assistantId)) {
            note({ kind: "cron", id: cronId, reason: `its assistant ${assistantId} was not imported (not a Deep Agent graph)` });
            return;
          }
          const threadId = isString(cron.thread_id) && cron.thread_id ? cron.thread_id : null;
          let agentKey: string;
          if (threadId) {
            agentKey = `${opts.prefix}${slugPart(threadId)}`;
            const known = importedKeys.has(agentKey) || (!opts.dryRun && (yield* api("GET", `/v2/agents/${encodeURIComponent(agentKey)}`)).status === 200);
            if (!known) {
              note({ kind: "cron", id: cronId, reason: `its thread ${threadId} is not imported yet; import that thread, then run the import again` });
              return;
            }
          } else {
            agentKey = `${opts.prefix}cron-${slugPart(cronId)}`;
            const plan = yield* definitionFor(assistantId);
            if (!opts.dryRun) yield* apiOk("PUT", `/v2/agents/${encodeURIComponent(agentKey)}`, { definition: plan.slug });
            note({ kind: "cron", id: cronId, reason: "a stateless cron started a new thread on each run; on camelRun it runs on one agent that keeps its history" });
          }
          if (cron.end_time) note({ kind: "cron", id: cronId, reason: "end_time is not imported: delete the schedule when it should stop" });
          const timeZone = [cron.timezone, payload.timezone, isObj(cron.metadata) ? cron.metadata.timezone : undefined].find(
            (v): v is string => isString(v) && v.length > 0,
          );
          const scheduleId = `lg_${slugPart(cronId)}`;
          if (!opts.dryRun) {
            yield* apiOk("POST", `/v2/agents/${encodeURIComponent(agentKey)}/schedules`, {
              id: scheduleId,
              cronExpr: schedule,
              ...(timeZone ? { timeZone } : {}),
              enabled: cron.enabled !== false,
              prompt,
            });
          }
          report.imported.schedules.push({ cronId, agentKey, scheduleId, cron: schedule });
        }));
        if (Exit.isFailure(imported)) {
          const error = Cause.squash(imported.cause);
          if (budgetExhausted(error)) return yield* Effect.failCause(imported.cause);
          note({ kind: "cron", id: cronId, reason: `import failed: ${errorText(error)}` });
        }
      }
    }
  });
  yield* importAll;
  report.source.requests = source.requestCount;

  // Belt and braces: nothing in the report may carry the source key.
  const body = source.scrub(JSON.stringify(report));
  return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
});
