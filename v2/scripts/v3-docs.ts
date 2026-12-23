// Regenerate with node --experimental-strip-types v2/scripts/v3-docs.ts from the repository root.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CUSTOM_VM_LIMITS, VM_SIZES } from "../shared/vm-size.ts";
import { v3Routes, type V3Operation } from "../worker/src/v3-routes.ts";
import { AGENT_PREFIX, STATUS, UNASSIGNED, UNTITLED_AGENT, v3ErrorCode } from "../worker/src/v3/model.ts";
import { EVAL_MAX_TRIALS, EVAL_RESULTS_PAGE_MAX, REPLAY_FIELDS, type CaseResult, type EvalRunView, type TrialMetrics } from "../worker/src/evals/types.ts";
import type { ImportHistoryBody } from "../worker/src/agent/history.ts";
import type { ScheduleBody } from "../worker/src/agent/schedules.ts";
import type { ConfigOverrides } from "../worker/src/lib/config-overrides.ts";
import type { BoundedFilesChanged } from "../worker/src/lib/files-changed.ts";
import { FILE_LIMITS } from "../worker/src/lib/limits.ts";
import type { RunIndexItem } from "../worker/src/runs-observability.ts";
import type { StatelessRunInput } from "../worker/src/stateless-run.ts";
import type { AgentUpsertInput, PendingInputView, RunRecord, RunUsage, StartRunInput } from "../worker/src/types.ts";

type Schema = Record<string, unknown>;
const text = { type: "string" };
const flag = { type: "boolean" };
const int = { type: "integer" };
const cursor = { type: ["string", "null"] };
const usd = { type: "number", minimum: 0 };
const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
const object = (properties: Schema = {}, ...required: string[]) => ({ type: "object", properties, ...(required.length && { required }) });
const list = (items: Schema) => ({ type: "array", items });
const state = { ...text, enum: Object.values(STATUS) };
const agentId = { ...text, pattern: "^" + AGENT_PREFIX };
const identity = { id: agentId, slug: text, name: text };
const parent = {
  agent: { type: ["string", "null"], description: "Recorded agent slug, if available." },
  agentId: { ...agentId, type: ["string", "null"], description: "Exact agent ID, or null for an unbound session." },
  agentName: { type: ["string", "null"] },
};
const runStatus = { ...text, enum: ["queued", "running", "input_required", "completed", "failed", "cancelled"] };
const title = { type: ["string", "null"], maxLength: 120, description: "First customer text or email subject, with whitespace collapsed. Null when history is disabled." };
const indexedOnly = { ...flag, description: "Only the tenant index row was available." };
const runId = { ...text, description: "Same value as id on run lists." };
const activeMs = { ...int, minimum: 0, description: "Time spent running, in milliseconds." };
const handoffTools = { ...list({ ...text, pattern: "^[A-Za-z0-9_.:-]{1,128}$" }), uniqueItems: true };
const disposition = { handedOff: flag, handoff: object({ tool: text, callId: text, at: int }, "tool", "callId", "at") };
const config = { handoffTools, instructions: text, model: text, tools: list(object()), builtins: list(text), mcpServers: list(object()), spendLimitUsd: usd };
const sessionRef = { ...text, description: "Session ID or key" };
const agentRef = { ...text, description: "Agent ID or slug" };
const agentWrite = {
  secretsFrom: { ...text, description: "Source agent ID or slug for matching *** placeholders. OAuth requires agents and credential:write." },
};
const writable = ["open", "resolved", "ignored"];
const issueState = { ...text, enum: [...writable, "regressed"] };
const transition = { state: issueState, actor: text, at: int, version: int };
const schemaVersion = { ...text, enum: ["v2", "v3"], default: "v3" };
const nullableInt = { type: ["integer", "null"] };
const occupancy = object({ busy: int, limit: nullableInt, queued: int }, "busy", "limit", "queued");
const count = { ...int, minimum: 0 };
const timestamp = { type: ["integer", "string"], minimum: 0 };
const bucketMs = { ...int, minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 3_600_000,
  description: "Width in milliseconds, starting at since. Request at most 288 time buckets." };
const slotGroup = { ...text, enum: ["tenant", "agent"] };
const webhookEvents = { ...list(text), type: ["array", "null"] };
const credential = { awsRoleArn: text, envName: text, allowedHosts: list(text), description: cursor, metadata: object() };
const modelOutcome = list(object({ id: text, reason: text }, "id", "reason"));
// Make additions to the Worker contracts a typecheck failure until their wire fields are documented.
type Fields<T> = Record<keyof T, Schema>;
const nullableObject = (properties: Schema = {}, ...required: string[]) =>
  ({ ...object(properties, ...required), type: ["object", "null"] });
const nullableList = (items: Schema) => ({ ...list(items), type: ["array", "null"] });
const positive = { ...int, minimum: 1 };
const limitFields = {
  maxCostUsd: { type: ["number", "null"], minimum: 0 },
  maxOutputTokens: { ...nullableInt, minimum: 1, maximum: 10_000_000 },
  maxTurnOutputTokens: { ...nullableInt, minimum: 1, maximum: 10_000_000 },
  streamIdleTimeoutSeconds: { ...nullableInt, minimum: 1, maximum: 3600 },
  maxTurnDurationSeconds: { ...nullableInt, minimum: 1, maximum: 7200 },
  maxIdenticalToolCalls: { ...nullableInt, minimum: 2, maximum: 100 },
};
const runLimits = { ...nullableObject(limitFields), additionalProperties: false };
const verifySpec = object({ command: text, timeoutSeconds: { ...positive, maximum: 1170 }, cwd: text,
  env: { type: "object", additionalProperties: text } }, "command");
const verify = { anyOf: [cursor, verifySpec] };
const initial = {
  prompt: text, idempotencyKey: text, whileRunning: { ...text, enum: ["queue", "steer"] },
  wait: flag, supersedeInputs: flag, admission: { ...text, enum: ["queue", "reject"] },
  maxSteps: positive, outputSchema: nullableObject(),
};
const limits = { ...limitFields, runLimits, spendLimitUsd: { ...limitFields.maxCostUsd, description: "Alias of maxCostUsd. If both are supplied they must match." } };
const stringMap = { type: "object", additionalProperties: text };
const webhookTool = { name: text, description: text, parameters: object(), url: text, headers: stringMap };
const sessionTool = {
  ...webhookTool, requiresApproval: flag, approvalSummary: { ...text, maxLength: 500 }, deferred: flag,
  async: flag, callbackTimeoutMs: int, client: flag, background: flag, mutating: flag, idempotent: flag,
} satisfies Fields<NonNullable<AgentUpsertInput["tools"]>[number]>;
const mcpServer = {
  name: text, url: text, headers: stringMap, audience: text, allowTools: list(text), denyTools: list(text),
  mutatingTools: list(text), idempotentTools: list(text), readOnlyTools: list(text), deferred: flag,
  auth: { oneOf: [
    object({ type: { const: "runtime" }, tokenFormat: { enum: ["legacy", "rfc9068"] } }, "type"),
    object({ type: { const: "credential" }, credential: text }, "type", "credential"),
  ] },
} satisfies Fields<Omit<NonNullable<AgentUpsertInput["mcpServers"]>[number], "vaultOAuth" | "vaultWag">>;
const sessionRun = {
  ...initial, ...limits, actor: { ...text, minLength: 1, maxLength: 200 }, keyScope: cursor,
  files: { ...list(object({ path: text, commit: { ...text, pattern: "^[a-f0-9]{64}$" }, contentType: text },
    "path", "commit", "contentType")), maxItems: FILE_LIMITS.attachments },
  outputSchemaRetries: { ...nullableInt, minimum: 0, maximum: 5 }, verify,
  outcome: nullableObject({ id: text, description: text, rubric: text, maxIterations: { ...positive, maximum: 20 } }, "id", "description", "rubric"),
  notify: nullableObject({ webhook: { ...text, format: "uri" } }, "webhook"),
  browserCredentials: { ...nullableList({
    ...object({ origin: { ...text, format: "uri" }, headers: stringMap, cookies: { anyOf: [text, stringMap] } }, "origin"),
    anyOf: [{ required: ["headers"] }, { required: ["cookies"] }], additionalProperties: false,
  }), maxItems: 10, writeOnly: true },
} satisfies Fields<Omit<StartRunInput, "origin" | "channelWatch">>;
const stateless = {
  ...limits, input: text, instructions: text, model: text, language: cursor, tools: list(object(webhookTool, "name")),
  admission: initial.admission, maxSteps: positive, outputSchema: initial.outputSchema,
  images: { ...list(object({ mediaType: text, data: { ...text, contentEncoding: "base64" } }, "mediaType", "data")), maxItems: 8 },
} satisfies Fields<StatelessRunInput>;
const stores = (extra: Schema = {}) => nullableList({ anyOf: [text, object({ storeId: text,
  access: { ...text, enum: ["read_only", "read_write"] }, ...extra }, "storeId")] });
const roster = nullableObject({ definitions: list(text), inline: cursor }, "definitions");
const browser = {
  provider: { enum: ["cloudflare", "cdp", "browser-use"] }, engine: { enum: ["kitesurf", "chromium"], description: "Cloudflare only." },
  proxyCountryCode: { ...cursor, pattern: "^[a-z]{2}$" }, profileId: text, solveCaptchas: flag, enableRecording: flag,
  timeoutMinutes: { ...positive, maximum: 240 },
  evaluate: flag, credentials: list(text), maxSessions: { ...positive, maximum: 10 }, idleTimeoutSeconds: { type: "number", minimum: 30, maximum: 1200 },
} satisfies Fields<NonNullable<AgentUpsertInput["browser"]>>;
const sandbox = {
  instanceType: { oneOf: [ref("SandboxInstanceType"), { type: "null" }], description: "Null selects the deployment default." },
  idleTimeoutSeconds: nullableInt, prewarm: { enum: ["auto", "always", "never", null] },
  packages: object({ system: list(text), pip: list(text), npm: list(text), cargo: list(text), go: list(text) }),
  setup: list({ anyOf: [text, object({ command: text, cwd: text }, "command")] }), env: stringMap,
  files: list(object({ path: text, data: { ...text, contentEncoding: "base64" } }, "path", "data")),
  services: list(object({ name: text, command: text, cwd: text, env: stringMap, ready: object(), restart: text }, "name", "command")),
  layout: object({ paths: object(), workdir: text }), dockerfile: text, dockerfileStrict: flag, buildContext: stringMap,
} satisfies Fields<Omit<NonNullable<AgentUpsertInput["sandbox"]>, "dockerfileUnmapped"> & { buildContext: unknown }>;
const domains = { allowedDomains: list(text), blockedDomains: list(text) };
// Definitions reject GitHub attachments. Only session creation starts an initial run.
type PublicConfig = Omit<AgentUpsertInput, "definition" | "modelNeedsChoosing" | "outputSchemaRetries">;
const agentDefaults = {
  ...config, tools: list(object(sessionTool, "name")), mcpServers: list(object(mcpServer, "name", "url")),
  runLimits: { ...nullableObject({ ...limitFields, maxCostUsd: { type: ["number", "null"], exclusiveMinimum: 0 } }), additionalProperties: false },
  engine: { const: "pi" }, credentials: nullableList({ anyOf: [text, object({ credential: cursor, env: text, git: object({ username: text }) }, "credential")] }),
  thinkingLevel: text, keyScope: cursor, language: cursor,
  toolIdentity: object({ subject: text, context: object() }, "subject"), builtinTools: nullableList(text),
  network: nullableObject({ allowedHosts: list(text), blockedHosts: list(text), packageManagers: flag }),
  webTools: nullableObject({
    search: object({ ...domains, userLocation: object({ city: text, region: text, country: text, timezone: text }) }),
    fetch: object({ ...domains, maxContentTokens: positive }),
  }), approvalRequired: list(text), skills: list(text),
  memoryStores: stores({ instructions: cursor }), historyStores: stores(),
  queue: object({ mode: { ...text, enum: ["each", "batch"] }, windowMs: int }),
  repoId: cursor, branch: text, idleTtlSeconds: int, compactThresholdTokens: positive,
  compactOnIdle: nullableObject({ enabled: flag, idleSeconds: int, minTokens: int, keepRecentTokens: int }),
  dreaming: object({ enabled: flag, idleSeconds: int, instructions: text, budgetUsd: usd }), history: nullableObject({ enabled: flag }),
  browser: { ...nullableObject(browser, "provider"), additionalProperties: false,
    description: "Only browser-use accepts proxyCountryCode, profileId, solveCaptchas, enableRecording and timeoutMinutes." },
  webProviders: nullableObject({ enabled: flag, order: list(text) }),
  search: nullableObject({ provider: text, fallback: list(text) }),
  workspace: nullableObject({ readOnly: flag, readOnlyPaths: list(text), sessionDir: flag, memoryDir: flag, rootUsers: flag }),
  sandbox: nullableObject(sandbox), delegateRoster: roster, workflowRoster: roster, verify,
  delegate: nullableObject({
    maxParallel: { ...nullableInt, minimum: 1, maximum: 100 }, defaultBranch: { enum: ["new", "shared", null] },
  } satisfies Fields<NonNullable<AgentUpsertInput["delegate"]>>),
} satisfies Fields<Omit<PublicConfig, keyof typeof initial | "githubRepos">>;
const createSession = {
  key: text, agent: { ...text, description: `Agent ID or slug. Omit to create an ${UNTITLED_AGENT}.` },
  ...agentDefaults, ...initial,
  githubRepos: nullableList(object({ url: text, credential: cursor, token: { ...cursor, writeOnly: true }, mountPath: cursor,
    checkout: nullableObject({ type: text, name: text, sha: text }), readOnly: flag }, "url")),
} satisfies Fields<PublicConfig & { key: string; agent: string }>;

function agentBody(action: "create" | "replace" | "update") {
  const slug = action === "create" ? text : { ...text, description: "If supplied, must match the existing slug." };
  const change = action === "update" ? "PATCH replaces only the supplied fields. "
    : action === "replace" ? "PUT replaces all defaults. " : "";
  return {
    ...object({ slug, name: text, ...agentDefaults, config: ref("AgentConfig") }, ...(action === "create" ? ["slug"] : [])),
    description: change + "Supply defaults at the top level or inside config. Keep slug and name at the top level.",
    if: { required: ["config"] }, then: { propertyNames: { enum: ["slug", "name", "config"] } },
    additionalProperties: false,
  };
}

const tokens = { inputTokens: int, outputTokens: int, cacheReadTokens: int, cacheWriteTokens: int, costUsd: usd };
const usage = {
  ...tokens, activeMs, costSource: text, vmMs: int, vmUsd: usd,
  vmMsByInstanceType: {
    type: "object", additionalProperties: count,
    description: "Command milliseconds by named size or custom:<vcpu>:<memoryMib>:<diskMb>.",
  },
  environmentWaitMs: int,
  vmBootMs: int, vmCommitMs: int, vmCommitPhasesMs: object(), webSearches: int, webFetches: int, webExtracts: int,
  webScreenshots: int, webSearchUsd: usd, browserCalls: int, browserMs: int, browserUsd: usd, byok: flag,
  reasoningRetries: int, firstToolMs: int, firstTokenMs: int, vmBootSource: text,
} satisfies Fields<Omit<RunUsage, "agentMs"> & { activeMs: number }>;
const responseTokens = { inputTokens: int, cachedInputTokens: int, cacheWriteTokens: int, uncachedInputTokens: int,
  outputTokens: int, reasoningTokens: int, costUsd: usd, costPending: flag };
const runError = nullableObject({ code: text, message: text, providerError: text });
const record = {
  id: text, sessionId: cursor, status: runStatus, actor: text, idempotencyKey: cursor, startedAt: int, endedAt: int,
  experimentId: text, experimentArm: text, configHash: text, runLimits, queuedAt: int, queuePosition: positive, historyAfter: int,
  text, output: { description: "Structured answer, or null." }, error: runError, batchedInto: cursor,
  outputGrade: object({ status: text, attempts: int, retries: int, maxRetries: int, errors: list(text) }),
  outcome: object({ id: text, maxIterations: int, evaluations: list(object()) }), verify: verifySpec,
  verification: object({ status: text, command: text, startedAt: int, durationMs: int, exitCode: int, stdout: text, stderr: text,
    stdoutBytes: int, stderrBytes: int, stdoutTruncated: flag, stderrTruncated: flag, attempts: int, error: runError }),
  inputs: list(ref("Input")),
  toolCalls: list(object({ id: text, name: text, ok: flag })), filesChanged: list(text), filesChangedSource: { const: "sandbox_writes" },
  filesChangedCount: int, filesChangedHidden: int, filesChangedTruncated: flag, commitPending: flag,
  skippedFiles: list(object({ path: text, size: int, limit: int })), usage: object(usage),
  responses: nullableList(object({ ...responseTokens, index: int, kind: text, provider: text, model: text, byok: flag, responseId: text, costSource: text })),
  totals: nullableObject({ ...responseTokens, modelTokensCostUsd: usd, vmUsd: usd, activeTimeUsd: usd, toolCostUsd: usd, reconciles: flag }),
  nextResponseOffset: count,
} satisfies Fields<Omit<RunRecord, "agentId"> & BoundedFilesChanged & { sessionId: string }>;
const indexed = {
  runId, sessionId: text, sessionKey: text, sessionDeleted: flag, status: runStatus, activeMs, userId: text, actor: text,
  experimentId: cursor, experimentArm: cursor, ...tokens, goals: list(object({ goal: text, source: text, at: int })), consoleUrl: cursor,
  startedAt: int, endedAt: nullableInt, durationMs: nullableInt, model: text, configHash: text, billingMode: text,
  errorCode: cursor, providerError: cursor, error: nullableObject({ layer: text, category: text, retryable: flag, rawCode: text, providerError: text }),
  failedTools: list(text), vmMs: int, firstTokenMs: nullableInt, firstToolMs: nullableInt,
  toolCallCount: int, toolErrorCount: int, filesChangedCount: int, agent: parent.agent,
} satisfies Fields<Omit<RunIndexItem, "agentId" | "agentKey" | "agentDeleted" | "agentMs" | "definitionSlug">
  & { sessionId: string; sessionKey: string; sessionDeleted: boolean; activeMs: number; agent: string }>;

const budget = object({ maxSpendUsd: { type: "number", exclusiveMinimum: 0, maximum: 100_000 } }, "maxSpendUsd");
const trial = {
  variant: text, caseId: text, trial: int, status: text, score: { type: ["number", "null"] }, outputExcerpt: cursor,
  metrics: object({ costPending: flag, durationMs: nullableInt, costUsd: usd, inputTokens: int, outputTokens: int,
    cacheReadTokens: int } satisfies Fields<TrialMetrics>),
  replay: object({ calls: list(text), lastTurn: int, divergence: object({ turn: int, expected: list(text), actual: list(text), reason: text }) }),
  graders: list(object()), source: object(), runRef: nullableObject({ agentId: cursor, agentKey: cursor, runId: cursor }), error: runError,
} satisfies Fields<CaseResult>;
const replay = {
  id: text, evalSet: { const: "@replay" }, evalSetVersion: int, lifecycle: text, status: { ...text,
    enum: ["queued", "running", "completed", "completed_with_errors", "budget_exhausted", "cancelled", "failed"] },
  cancelling: flag, partial: flag, label: cursor, trials: int, maxConcurrency: int, budget,
  spend: object({ agentUsd: usd, judgeUsd: usd, totalUsd: usd }), variants: list(object({ name: text, agent: text, model: cursor, swarmId: cursor })), summary: list(object()),
  comparison: nullableObject(), replay: object({ agentId: text, runId, turn: int, atSeq: int, original: object({ text, calls: list(text) }) }),
  results: list(object(trial)),
  resultsNextCursor: cursor, error: runError, createdAt: int, endedAt: nullableInt,
} satisfies Fields<EvalRunView>;

const workflowStatus = { ...text, enum: ["running", "idle", "parked", "completed", "stopped", "failed"] };
const workflowBudget = { type: ["number", "null"], description: "Null removes the budget only for full-access keys." };
const workflow = {
  code: text, input: {}, wait: flag, idempotencyKey: text, name: text, description: cursor, budgetUsd: workflowBudget,
  phases: list(object({ id: text, name: text, description: cursor }, "name")), timeoutSeconds: usd,
  maxChildren: int, actor: text, notify: { ...object({ webhook: text }, "webhook"), type: ["object", "null"] },
};
const entryFields = { ...workflow, repo: text, credential: text, model: text, waitSeconds: int };
const startAliases = {
  requestId: { ...text, description: "Alias of idempotencyKey. Both must agree if supplied." },
  validateOnly: { ...flag, description: "Run managed validation without starting a workflow or creating a host." },
};
const schemas = {
  Workflow: object({
    workflowId: text, replayScope: text, status: workflowStatus, result: {}, output: {}, logs: list(text),
    error: { ...object({ code: text, message: text }, "code", "message"), type: ["object", "null"] },
    startedAt: int, endedAt: nullableInt, costUsd: usd, waiting: list(object()), resumeCount: int,
  }, "workflowId", "status", "replayScope"),
  WorkflowEntry: { allOf: [ref("Workflow"), object({
    taskId: text, sessionKey: text, cursor: int, newEvents: list(object()), moreEvents: flag, cancelled: flag,
  }, "taskId", "sessionKey")] },
  Credential: object({
    id: text, key: text, ...credential, inject: list(text),
    awsOidc: object({ issuer: text, audience: text, subject: text }, "issuer", "audience", "subject"),
  }, "id", "key", "envName", "allowedHosts"),
  Model: object({
    id: text, provider: text, modelId: text, aliases: list(text), reasoning: flag, contextWindow: nullableInt,
    maxTokens: nullableInt, input: list(text), cost: { type: ["object", "null"] }, pricingNote: text, pricingUrl: text,
    available: flag, unavailableReason: text, replacement: text, retiredOn: text,
  }, "id", "provider", "modelId", "reasoning", "contextWindow", "cost", "available"),
  ReadMetadata: object({
    scope: object({ filters: object(), timeRange: object({ since: nullableInt, untilExclusive: nullableInt }) }),
    coverage: object({ source: text, sampled: flag, truncated: flag, note: text }),
    nextCursor: { ...cursor, description: "Continuation for this read, or null. Native offsets and sequence fields are unchanged." },
  }, "scope", "coverage", "nextCursor"),
  SlotBucket: object({
    start: { ...int, description: "Inclusive start in epoch milliseconds." },
    end: { ...int, description: "Exclusive end in epoch milliseconds." },
    agentId: { ...parent.agentId, description: "Agent ID, or null for the team total or unassigned work." },
    peakAt: { ...int, description: "First epoch millisecond when running + queued peaked in this bucket." },
    running: { ...count, description: "Slots held at peakAt." },
    queued: { ...count, description: "Runs waiting for admission at peakAt." },
    queuedByCause: { ...object({ concurrency: count, rate_limit: count }, "concurrency", "rate_limit"),
      description: "Runs waiting at peakAt, grouped by the reason they entered the admission queue." },
    limit: { ...nullableInt, description: "Concurrency limit at peakAt, or null if unlimited." },
    limitScope: { ...text, const: "tenant", description: "All agents share the tenant limit." },
    atLimitMs: { ...count, description: "Milliseconds when this group's running count reached or exceeded the limit then in force." },
    transitions: { ...count, description: "Distinct milliseconds when the counts or limit changed." },
  }, "start", "end", "agentId", "peakAt", "running", "queued", "queuedByCause", "limit", "limitScope", "atLimitMs", "transitions"),
  Person: object({ id: text, aliases: list(text), firstSeen: nullableInt, lastSeen: nullableInt,
    converted: flag, firstConvertedAt: nullableInt, resolvedFromAlias: cursor, runsCount: int, failedRunsCount: int, goalHitsCount: int }, "id"),
  Goal: object({ slug: text, name: text, session: cursor, enabled: flag, matcher: object() }, "slug", "matcher"),
  Experiment: object({ id: text, sessionId: text, sessionKey: text, lifecycle: text, state: text, candidate: object() }, "id"),
  Webhook: object({ id: text, url: text, events: webhookEvents, enabled: flag, createdAt: int, schemaVersion }, "id", "schemaVersion"),
  Issue: object({
    id: text, key: text, ...transition, history: list(object(transition)), layer: text, category: text, toolName: text,
    rawCodes: list(text), count: int, failedRunCount: int, recoveredCount: int, affectedPeople: int,
    firstSeen: text, lastSeen: text, consoleUrl: text, sampleSummary: text,
    exampleRuns: list(object({ sessionId: text, runId, stepId: text, ts: text, recovered: flag, runStatus: text, consoleUrl: text })),
  }, "id", "key", "state", "actor", "at", "version"),
  SandboxInstanceType: {
    description: "Cloudflare workspace VM size. Larger sizes cost more per command second.",
    oneOf: [
      { ...text, enum: VM_SIZES },
      {
        ...object({
          vcpu: { type: "number", ...CUSTOM_VM_LIMITS.vcpu },
          memoryMib: { ...int, ...CUSTOM_VM_LIMITS.memoryMib },
          diskMb: { ...int, ...CUSTOM_VM_LIMITS.diskMb },
        }, "vcpu", "memoryMib", "diskMb"),
        additionalProperties: false,
      },
    ],
  },
  AgentConfig: { ...object(agentDefaults), additionalProperties: false },
  Agent: object({ ...identity, config: ref("AgentConfig"), createdAt: int, updatedAt: int }, "id", "slug", "name", "config"),
  Input: object({
    id: text, runId: text, toolCallId: text, waitId: text, workflowId: text, kind: text, status: text, expiresAt: int,
    prompt: { oneOf: [text, object({
      tool: text, args: {}, message: text, summary: text,
      person: { ...object({ id: text, name: text }, "id"),
        description: "Requesting run or workflow actor (person ID or alias) and optional display name. Unverified." },
    })] },
  } satisfies Fields<PendingInputView & { waitId: string; workflowId: string }>),
  Session: object({
    id: { ...text, pattern: "^agt_" }, key: text, state, kind: { ...text, enum: ["customer", "system"] },
    status: { ...text, enum: ["running", "idle"], description: "Runtime activity on session detail. Use state for the lifecycle." },
    ...parent,
    handedOff: flag, handoffTools,
    agentRevision: nullableInt, model: text, effectiveModel: text, keyScope: cursor, repoId: cursor, branch: text,
    createdAt: int, updatedAt: int, isRunning: flag, waitingForAnswer: flag, failedRuns24h: int,
    lastRun: { ...object({ id: text, status: runStatus, at: int, error: object({ code: text, providerError: text }) }), type: ["object", "null"] },
    created: flag, run: ref("Run"), engine: { const: "pi" }, builtinTools: nullableList(text), language: cursor,
    sandbox: object({ ...sandbox, instanceType: ref("SandboxInstanceType") }), sandboxStatus: object(),
    sessionToken: { ...text, readOnly: true, description: "Only on authorized creation. Keep private." },
  }, "id", "key", "state", "agent", "agentId", "agentName"),
  Deletion: object({
    sessionId: text, statusUrl: text, status: { ...text, enum: [STATUS.deleting, "deleted", "failed"] },
  }, "sessionId", "statusUrl", "status"),
  Run: object({
    ...record, runId, title, ...parent, ...disposition, indexedOnly,
    children: list(object({ sessionId: text, sessionKey: text, runId, status: text, costUsd: { type: ["number", "null"] } })),
    treeCostUsd: { type: ["number", "null"] },
    replayPoints: list(object({ turn: positive, atSeq: int, after: text })),
  }, "id", "status"),
  IndexedRun: object({
    ...indexed, id: text, title, ...parent, ...disposition, personId: text, indexedOnly,
  }, "id", "runId", "sessionId", "agent", "agentId", "agentName", "status"),
  Replay: object(replay, "id", "evalSet", "status", "budget"),
  Calls: object({ runId: text, sessionId: text, ...parent, indexedOnly, calls: list(object({
    id: text, kind: { ...text, enum: ["model", "tool"] },
  }, "kind")), nextResponseOffset: int }, "calls"),
  Error: object({ error: object({
    code: { ...text, examples: ["definition_not_found", "agent_not_found"].map(v3ErrorCode) }, message: text,
  }, "code", "message") }, "error"),
};

type Operation = { summary: string; body?: Schema; query?: Schema; result?: Schema };
const run = {
  summary: "Start a run in this session",
  body: object(sessionRun, "prompt"),
  result: ref("Run"),
};
const detail = {
  summary: "Get one run", query: { include: { ...text, enum: ["responses", "children", "replayPoints"] }, responseOffset: int }, result: ref("Run"),
};
const calls = { summary: "List model and tool calls", query: { responseOffset: int }, result: ref("Calls") };
const artifacts = { summary: "Read a diff or patch", query: { kind: text, branch: text, base: text, mountPath: text, offset: int, limit: int } };
const cancel = { summary: "Cancel an open run", result: ref("Run") };
const range = { since: text, until: text, limit: int };
const goal = { goal: text, goalHit: flag };
const admission = { ...range, kind: text, session: sessionRef, origin: text, actor: text };
const filters = {
  handedOff: flag, session: sessionRef, agent: { ...text, description: "Recorded slug, including earlier agents with the same slug." },
  agentId: { ...agentId, description: "Exact agent ID." }, agentSlug: { ...text, description: "Alias of agent." },
  ...range, ...goal, status: text, actor: text, userId: text, model: text, personId: text, personFirstSeenSince: text,
  personFirstSeenUntil: text,
  user: { ...text, description: "Alias of userId. Do not combine with userId or personId." },
  userFirstSeenSince: { ...text, description: "Alias of personFirstSeenSince." },
  userFirstSeenUntil: { ...text, description: "Alias of personFirstSeenUntil." },
  tool: text, errorCode: text, errorLayer: text, errorCategory: text, configHash: text,
};
const context = object({ summary: text, keepLast: int });
const operations: Record<V3Operation, Operation> = {
  get_me: { summary: "Read the current team and its activity",
    result: object({ tenantId: text, busySessions: object({ active: int, limit: int, queued: int }) }) },
  get_limits: { summary: "Read current rate and concurrency limits",
    result: object({ tier: text, rateLimitRpm: int, concurrentSessions: occupancy }) },
  get_slot_history: {
    summary: "Read slot and queue counts at peak demand and time at the limit",
    query: {
      since: { ...timestamp, description: "Inclusive start in epoch milliseconds or ISO 8601. A duration such as 24h counts back from the end of the current millisecond. Defaults to the last 24 hours." },
      until: { ...timestamp, description: "Inclusive end in epoch milliseconds or ISO 8601. Relative bounds count back from the same instant, so since=6h&until=1h covers five hours. Defaults to now." },
      bucketMs,
      agent: { ...text, description: `Agent ID, current slug or ${UNASSIGNED}. An unknown slug returns 404 agent_not_found. Use the ID for a deleted agent.` },
      groupBy: { ...slotGroup, description: "Defaults to tenant. The agent filter implies groupBy=agent and conflicts with groupBy=tenant (400 invalid_request)." },
      cursor: { ...text, description: "Pass nextCursor for the next page when grouping by agent without an agent filter." },
    },
    result: object({
      buckets: { ...list(ref("SlotBucket")), maxItems: 288 },
      scope: object({ tenantId: text, filters: object({ agent: text }), groupBy: slotGroup, bucketMs }),
      coverage: object({ source: { ...text, const: "slot_history" }, sampled: { ...flag, const: false },
        availableSince: { ...int, description: "First retained instant in epoch milliseconds." },
        untilExclusive: { ...int, description: "Exclusive end of observation in epoch milliseconds." } }),
    }, "buckets"),
  },
  get_billing: { summary: "Read billing and ledger activity", query: { detail: flag, limit: int, cursor: text },
    result: object({ busySessions: occupancy, concurrentSessions: occupancy, recent: list(object()), usage: list(object()) }) },
  get_usage: { summary: "Read daily usage or group by session", query: { days: int, by: { ...text, enum: ["session"] }, session: text, limit: int },
    result: object({ days: list(object()), sessions: list(object()), otherSessions: { type: ["object", "null"] } }) },
  list_experiments: { summary: "List experiments", result: object({ experiments: list(ref("Experiment")) }) },
  get_experiment: { summary: "Read an experiment", result: ref("Experiment") },
  get_experiment_results: { summary: "Compare control and candidate results", result: object({ control: object(), candidate: object() }) },
  list_people: { summary: "List people by activity or goal",
    query: { ...range, ...goal, cursor: text, seen: { ...text, enum: ["first", "last"], default: "last" },
      firstSeenSince: text, firstSeenUntil: text, lastSeenSince: text, lastSeenUntil: text },
    result: object({ people: list(ref("Person")), count: int, truncated: flag }) },
  get_person: { summary: "Read a person by ID or alias", result: ref("Person") },
  list_goals: { summary: "List goals", query: { session: text, enabled: flag }, result: object({ goals: list(ref("Goal")) }) },
  get_goal: { summary: "Read a goal and its matcher", result: ref("Goal") },
  list_customer_events: { summary: "List customer events", query: { ...range, cursor: text, name: text, actor: text, personId: text,
      userId: { ...text, description: "Alias of personId. Supply only one." }, session: text, runId: text },
    result: object({ count: int, truncated: flag, events: list(object({ name: text, personId: text, session: cursor, properties: object() })) }) },
  list_admission_events: { summary: "List admission events", query: { ...admission, cursor: text, errorCode: text },
    result: object({ count: int, events: list(object({ kind: text, sessionId: text, personId: text, origin: text })) }) },
  summarize_admission: { summary: "Group admission events", query: { ...admission, days: int, groupBy: { ...text, enum: ["kind", "session", "day"] } },
    result: object({ groupBy: text, totals: object(), groups: list(object()) }) },
  query_sql: { summary: "Run a read-only analytics query including runs.title (nullable text) and runs.handoff (nullable boolean)", body: object({ sql: text, limit: int, schemaVersion }, "sql"),
    result: object({ rows: list(object()), columns: list(object()), count: int, cut: flag, truncated: flag }) },
  list_webhooks: { summary: "List webhook subscriptions and delivery health", result: object({ webhooks: list(ref("Webhook")) }) },
  get_credential: { summary: "Read native credential metadata", result: ref("Credential") },
  put_credential: { summary: "Create or update an AWS role credential",
    body: object(credential, "awsRoleArn"), result: ref("Credential") },
  delete_credential: { summary: "Delete a native credential", result: object({ key: text, deleted: flag }) },
  create_webhook: { summary: "Subscribe a URL to team events",
    body: object({ url: text, events: webhookEvents, schemaVersion, secret: { ...text, writeOnly: true } }, "url"),
    result: { allOf: [ref("Webhook"), object({ secret: { ...text, readOnly: true, description: "REST creation only. Keep private." } })] } },
  update_webhook: { summary: "Change or pause a subscription", body: object({ url: text, events: webhookEvents, enabled: flag }), result: ref("Webhook") },
  test_webhook: { summary: "Send a webhook test", result: object({ delivery: object() }) },
  delete_webhook: { summary: "Delete a subscription", result: object({ deleted: flag }) },
  create_agent: { query: agentWrite, summary: "Create an agent", body: agentBody("create"), result: ref("Agent") },
  list_models: {
    summary: "List usable models or include unavailable models",
    query: { provider: text, q: text, available: flag, include: text, keyScope: text, reasoning: flag,
      detail: { ...flag, default: true }, limit: { ...int, minimum: 1, default: 30, description: "Capped at 100" }, cursor: text },
    result: object({ models: list(ref("Model")), total: int, defaultModel: text }, "models", "total", "defaultModel"),
  },
  get_model: { summary: "Read a model by URL-encoded catalog ID", query: { keyScope: text }, result: ref("Model") },
  list_agents: { summary: "List agents", result: object({ agents: list(ref("Agent")) }, "agents") },
  get_agent: { summary: "Read defaults", result: ref("Agent") },
  replace_agent: { query: agentWrite, summary: "Replace defaults", body: agentBody("replace"), result: ref("Agent") },
  update_agent: { query: agentWrite, summary: "Edit name or defaults", body: agentBody("update"), result: ref("Agent") },
  delete_agent: { summary: "Delete the agent and keep its sessions", result: object({ deleted: flag }) },
  create_session: {
    summary: "Create a session", result: ref("Session"),
    body: object(createSession),
  },
  list_sessions: {
    summary: "Filter sessions", result: object({
      sessions: list(ref("Session")), total: int, complete: flag,
      counts: object({ total: int, waitingForAnswer: int, lastRunFailed: int }), failures24h: object({ runs: int, sessions: int }),
    }, "sessions", "total", "counts", "failures24h"),
    query: { agent: { ...text, description: `Agent ID, slug or ${UNASSIGNED}` }, state, includeSystem: flag, modelDiffers: flag, cursor: text,
      prefix: text, order: { ...text, enum: ["recent", "id"], default: "recent" }, channel: text, personId: text, person: text, email: text,
      limit: { ...int, minimum: 1, maximum: 200, default: 50 } },
  },
  get_session: { summary: "Get current settings and state", result: ref("Session") },
  delete_session: { summary: "Start deletion", query: { keepRepo: flag }, result: ref("Deletion") },
  get_session_deletion: { summary: "Check deletion progress", result: ref("Deletion") },
  reset_session_models: {
    summary: "Switch idle sessions to their current agent models",
    body: { oneOf: [
      { ...object({ ids: { ...list(text), minItems: 1 }, dryRun: flag, cursor: text }, "ids"), additionalProperties: false },
      { ...object({ modelDiffers: { const: true }, agent: agentRef, dryRun: flag, cursor: text }, "modelDiffers"), additionalProperties: false },
    ] },
    result: object({ requested: count, matched: count, switched: count, wouldSwitch: count, skipped: count, failed: count,
      skips: modelOutcome, failures: modelOutcome, nextCursor: cursor },
      "requested", "matched", "switched", "wouldSwitch", "skipped", "failed", "skips", "failures", "nextCursor"),
  },
  update_session_config: {
    summary: "Replace selected settings on an existing session", result: ref("Session"),
    body: { ...object({
      instructions: text, systemPrompt: { ...text, description: "Alias for instructions" },
      tools: config.tools, mcpServers: config.mcpServers, builtins: config.builtins,
      builtinTools: { ...list(text), type: ["array", "null"] }, skills: list(text), approvalRequired: list(text),
      sandbox: agentDefaults.sandbox,
    }), minProperties: 1, additionalProperties: false, description: "Omitted settings stay unchanged. Empty arrays clear tools and MCP servers." },
  },
  update_session_model: {
    summary: "Change the model while idle",
    body: object({
      model: text, expectedModel: text, keyScope: { ...cursor, description: "Omit to keep the current scope. Null clears it." },
    }, "model", "expectedModel"),
  },
  update_session_spend_limit: {
    summary: "Change the spend limit while idle",
    body: object({ spendLimitUsd: usd, expectedSpendLimitUsd: usd }, "spendLimitUsd", "expectedSpendLimitUsd"),
  },
  ensure_session_repo: { summary: "Ensure a repository exists" },
  upload_files: {
    summary: "Upload session files for a message or run",
    body: object({ files: {
      ...list({
        ...object({
          name: { ...text, description: "Plain filename up to 255 UTF-8 bytes" },
          text, base64: { ...text, contentEncoding: "base64" }, contentType: { ...text, maxLength: 255 },
        }, "name"),
        oneOf: [{ required: ["text"] }, { required: ["base64"] }],
      }),
      minItems: 1, maxItems: FILE_LIMITS.attachments, description: "Both request and repository write must fit in 32 MiB of JSON each.",
    } }, "files"),
    result: object({ files: sessionRun.files }, "files"),
  },
  send_message: run, start_run: run,
  list_session_runs: { summary: "Read recent session runs", result: object({ runs: list(ref("Run")), cursor: int, activeRunId: cursor, version: text }) },
  get_session_run: { ...detail, query: { ...detail.query, by: text } },
  list_session_calls: { ...calls, query: { ...calls.query, by: { const: "idempotency-key" } } },
  get_session_run_artifacts: artifacts, cancel_session_run: cancel,
  replay_run: {
    summary: "Replay a recorded run", result: object({ id: text }, "id"),
    body: { ...object({
      turn: positive, atSeq: int, tools: { const: "recorded" }, trials: { ...positive, maximum: EVAL_MAX_TRIALS }, budget,
      overrides: { ...object({ instructions: text, model: text, thinkingLevel: text, builtins: list(text), builtinTools: nullableList(text),
        skills: list(text), tools: list({ ...object({ name: text, description: text, parameters: object() }, "name"), additionalProperties: false }) } satisfies Fields<ConfigOverrides>),
        additionalProperties: false },
    } satisfies Record<typeof REPLAY_FIELDS[number], Schema>, "budget"), additionalProperties: false, oneOf: [{ required: ["turn"] }, { required: ["atSeq"] }] },
  },
  get_replay: { summary: "Read a replay and its trial results", result: ref("Replay"),
    query: { results: { ...flag, default: true }, resultsLimit: { ...positive, maximum: EVAL_RESULTS_PAGE_MAX }, resultsCursor: text } },
  cancel_replay: { summary: "Cancel a replay", result: ref("Replay") },
  abort_session: { summary: "Stop work in this session", body: object({ keepQueued: flag, supersedeInputs: flag }) },
  list_events: { summary: "Read a JSON event page or stream SSE over HTTP", query: {
    runId: text, after: text, follow: { ...text, enum: ["1"], description: "Keep an idle session SSE stream open." },
  } },
  get_history: { summary: "Read messages", query: { before: text, after: int, limit: int } },
  import_history: {
    summary: "Import messages",
    body: object({
      messages: list(object()), append: flag, appendFromAgentId: { ...cursor, description: "Source session key or ID." },
      compaction: {
        ...object({
          id: text, upToSeq: int, summary: text, createdAt: int,
        } satisfies Fields<NonNullable<ImportHistoryBody["compaction"]>>, "id", "upToSeq", "summary", "createdAt"),
        type: ["object", "null"],
      },
    } satisfies Fields<ImportHistoryBody>),
  },
  compact_session: { summary: "Summarize earlier messages", body: context },
  reset_context: { summary: "Reset the model context", body: context },
  fork_session: { summary: "Fork session history", body: object({ key: text, atSeq: int, atCommit: text, forkRepo: flag, instructions: text, toolIdentity: agentDefaults.toolIdentity }) },
  list_inputs: { summary: "List pending inputs", result: object({ runs: list(ref("Run")), workflowWaits: list(ref("Input")) }) },
  answer_input: { summary: "Respond to an input", body: object({ answer: {}, approved: flag, message: text, wait: flag, actor: text }) },
  start_workflow: {
    summary: "Start a workflow on this session", result: ref("Workflow"),
    body: object({
      ...workflow, ...startAliases, spendLimitUsd: workflowBudget, pauseOnBudget: flag,
      notifyOnComplete: { ...flag, description: "Wake the session when the workflow finishes." },
    }, "code"),
  },
  list_workflows: { summary: "List workflows newest first", query: { limit: int, status: workflowStatus, cursor: text }, result: object({ workflows: list(ref("Workflow")) }) },
  get_workflow: { summary: "Read a workflow record", result: ref("Workflow") },
  resume_workflow: { summary: "Resume with an optional new budget", body: object({ budgetUsd: workflowBudget }), result: ref("Workflow") },
  cancel_workflow: { summary: "Stop a workflow", result: ref("Workflow") },
  start_workflow_entry: { summary: "Start on a managed host", body: object({ ...entryFields, ...startAliases }, "code"), result: ref("WorkflowEntry") },
  get_workflow_entry: { summary: "Poll by task handle and page events", query: { cursor: count, waitSeconds: int }, result: ref("WorkflowEntry") },
  cancel_workflow_entry: { summary: "Stop by task handle", result: ref("WorkflowEntry") },
  validate_workflow: { summary: "Check a managed workflow without starting it", body: object(entryFields, "code"), result: object({ valid: flag, errors: list(object()), warnings: list(object()), plan: object() }, "valid") },
  create_schedule: {
    summary: "Schedule work",
    body: {
      ...object({
        id: text, prompt: text, intervalSeconds: { ...int, minimum: 1 }, cron: text, cronExpr: text, timeZone: text, enabled: flag,
        runAt: {
          description: "For a one-time schedule, omit cron, cronExpr and intervalSeconds. Supply an ISO timestamp or Unix milliseconds.",
          oneOf: [{ ...text, format: "date-time" }, { type: "number", exclusiveMinimum: 0 }],
        },
        workflow: {
          ...object({
            code: text, codeRef: { ...text, description: "Path in the session repository, resolved when scheduling." },
            input: {}, budgetUsd: { type: "number", exclusiveMinimum: 0, description: "Required for scoped API keys." },
          } satisfies Fields<NonNullable<ScheduleBody["workflow"]>>),
          oneOf: [{ required: ["code"] }, { required: ["codeRef"] }],
        },
      } satisfies Fields<ScheduleBody>),
      oneOf: [{ required: ["prompt"] }, { required: ["workflow"] }],
      anyOf: [{ required: ["intervalSeconds"] }, { required: ["cron"] }, { required: ["cronExpr"] }, { required: ["runAt"] }],
    },
  },
  list_schedules: { summary: "List schedules" },
  delete_schedule: { summary: "Remove a schedule" },
  dream: { summary: "Consolidate memory" },
  run_stateless: {
    summary: "Run once without a session", result: ref("Run"),
    body: object(stateless, "input"),
  },
  list_issues: {
    summary: "List issues by state and agent",
    query: { agent: agentRef, state: issueState, session: text, personId: text, actor: text, layer: text, category: text,
      model: text, tool: text, recovered: { ...text, enum: ["true", "false", "all"] }, since: text, until: text, limit: int, offset: int, cursor: text },
    result: object({ issues: list(ref("Issue")), countName: text, count: int, totalErrors: int, scope: object(), coverage: object(),
      limit: int, offset: int, truncated: flag, cut: flag }),
  },
  get_issue: { summary: "Read an issue and its state history", result: ref("Issue") },
  update_issue: { summary: "Resolve, ignore or reopen an issue", body: object({ state: { ...text, enum: writable } }, "state"), result: ref("Issue") },
  list_runs: {
    summary: "List indexed runs", query: { ...filters, cursor: text },
    result: object({ runs: list(ref("IndexedRun")), count: int, countName: text, truncated: flag, cut: flag, nextCursor: cursor }),
  },
  summarize_runs: { summary: "Group indexed runs", query: { ...filters, groupBy: text, days: int } },
  get_run: { ...detail, result: { anyOf: [ref("Run"), ref("IndexedRun")] }, summary: "Open a run by ID with responses or its indexed summary" },
  list_calls: { ...calls, summary: "List calls by run ID or return the indexed summary" }, get_run_artifacts: artifacts, cancel_run: cancel,
};

const content = (schema: Schema) => ({ content: { "application/json": { schema } } });
const paths: Record<string, Schema> = {};
const table = ["| HTTP | MCP tool | Action |", "| --- | --- | --- |"];
for (const operationId of Object.keys(v3Routes) as V3Operation[]) {
  const [method, template] = v3Routes[operationId];
  const { summary, body, query, result } = operations[operationId];
  const workflowStart = operationId === "start_workflow" || operationId === "start_workflow_entry";
  const success = workflowStart ? { oneOf: [result, operations.validate_workflow.result] }
    : method === "GET" || operationId === "query_sql"
    ? { allOf: [result ?? object(), ref("ReadMetadata")] } : result ?? object();
  const parameters: Schema[] = [];
  const path = template.replace(/:(\w+)/g, (_, name) => {
    const schema = name === "agent" ? agentRef : name === "session" ? sessionRef : text;
    parameters.push({ in: "path", name, required: true, schema });
    return "{" + name + "}";
  });
  for (const [name, schema] of Object.entries(query ?? {})) parameters.push({ in: "query", name, schema });
  if (operationId === "put_credential") parameters.push({ in: "header", name: "If-None-Match", schema: { const: "*" }, description: "Create only." });
  if (operationId === "create_session") parameters.push({ in: "header", name: "Idempotency-Key", schema: text });
  if (["create_session", "send_message", "start_run", "answer_input"].includes(operationId)) {
    parameters.push({
      in: "header", name: "traceparent", schema: text,
      description: "W3C version 00 context for a new session run. Missing or invalid values start a fresh trace.",
      example: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
  }
  const response = content(success);
  if (operationId === "list_events") {
    parameters.push({ in: "header", name: "Last-Event-ID", schema: { ...int, minimum: 0 }, description: "Overrides after for SSE." });
    Object.assign(response.content, { "text/event-stream": { schema: text } });
  }
  (paths[path] ??= {})[method.toLowerCase()] = {
    operationId, summary, parameters,
    ...(body && { requestBody: { required: !!body.required || !!body.minProperties || !!body.oneOf || query === agentWrite, ...content(body) } }),
    responses: {
      "2XX": { description: "Success", ...response },
      ...(workflowStart && {
        "422": { description: "Workflow failed", ...content(result!) },
      }),
      default: { description: "Request failed", ...content(ref("Error")) },
    },
  };
  table.push(`| \`${method} ${path}\` | \`${operationId}\` | ${summary} |`);
}

export const docs = new URL("../../docs/v3/", import.meta.url);
const marker = "<!-- v3-docs.ts -->";
export function reference() {
  const intro = readFileSync(new URL("README.md", docs), "utf8").split(marker)[0].trimEnd();
  return [intro, "", marker, "", ...table, ""].join("\n");
}

// Keep generated diffs local to the changed paths and schemas.
const entries = (value: Schema, indent: string) =>
  Object.entries(value).map(([k, v]) => `${indent}${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n");
export const openapi = `{
  "openapi": "3.1.0",
  "info": {"title":"camelRun native API","version":"3.0.0"},
  "servers": [{"url":"https://run.camelai.com"}],
  "security": [{"bearer":[]}],
  "paths": {
${entries(paths, "    ")}
  },
  "components": {
    "securitySchemes": {"bearer":{"type":"http","scheme":"bearer"}},
    "schemas": {
${entries(schemas, "      ")}
    }
  }
}
`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(new URL("README.md", docs), reference());
  writeFileSync(new URL("openapi.json", docs), openapi);
}
