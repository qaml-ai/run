"""Typed shapes of the camelRun v2 wire format.

Keys are the API's own camelCase names, so a value can be passed straight back to the API.
Every shape is a ``TypedDict``: at runtime it is a plain ``dict``, and fields the server adds
later are kept rather than dropped.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, TypedDict, Union

RunStatus = Literal["queued", "running", "input_required", "completed", "failed", "cancelled"]
"""A run's status. ``queued`` and ``running`` are active; the rest are settled."""

WhileRunning = Literal["queue", "steer"]

JSONObject = Dict[str, Any]


# ---- Tenant, tokens, models ----------------------------------------------------------------


class BusyAgents(TypedDict):
    active: int
    limit: int


class TenantInfo(TypedDict, total=False):
    """``GET /v2/me``."""

    tenantId: str
    name: str
    balanceUsd: float
    tier: str
    busyAgents: BusyAgents


class ApiToken(TypedDict, total=False):
    """An API key. ``token`` (the secret) is present only in the response that created it."""

    id: str
    name: str
    token: str
    prefix: str
    scopes: List[str]
    createdAt: int
    lastUsedAt: Optional[int]


class Model(TypedDict, total=False):
    """One entry of ``GET /v2/models``."""

    id: str
    provider: str
    modelId: str
    name: str
    reasoning: bool
    contextWindow: Optional[int]
    maxTokens: Optional[int]
    input: List[str]
    cost: Optional[JSONObject]
    available: bool
    unavailableReason: str
    retiredOn: str
    replacement: str


class OtelExportStatus(TypedDict):
    pending: int
    failed: int
    dropped: int
    lastError: Optional[str]
    lastSuccessAt: Optional[int]


class OtelExportTest(TypedDict, total=False):
    ok: bool
    error: str


class OtelExportView(TypedDict, total=False):
    """An account destination or an agent override. The server masks all header values."""

    agentId: Optional[str]
    configured: bool
    endpoint: Optional[str]
    headers: Dict[str, str]
    status: OtelExportStatus
    test: OtelExportTest


# ---- Agents ---------------------------------------------------------------------------------


class ToolDefinition(TypedDict, total=False):
    """A custom tool. ``url`` makes it a webhook tool."""

    name: str
    description: str
    parameters: JSONObject
    url: str
    headers: Dict[str, str]
    requiresApproval: bool
    deferred: bool
    client: bool
    # ``async`` is a Python keyword, so it cannot be a TypedDict field here; pass it in a plain dict.
    callbackTimeoutMs: int


class McpServerConfig(TypedDict, total=False):
    name: str
    url: str
    headers: Dict[str, str]
    allowTools: List[str]
    deferred: bool


class CustomSandboxInstanceType(TypedDict):
    """0.0625–8 vCPU, 256–24576 MiB memory, 2000–40000 MB disk. The image must fit on disk."""

    vcpu: float
    memoryMib: int
    diskMb: int


SandboxInstanceType = Union[Literal["standard-1", "standard-2", "standard-3", "standard-4"], CustomSandboxInstanceType]


class SandboxConfig(TypedDict, total=False):
    """An agent's sandbox settings. Use instanceType=None for the deployment default."""

    instanceType: Optional[SandboxInstanceType]
    idleTimeoutSeconds: Optional[int]
    prewarm: Optional[Literal["auto", "always", "never"]]
    packages: JSONObject
    setup: List[Union[str, JSONObject]]
    env: Dict[str, str]
    files: List[JSONObject]
    services: List[JSONObject]
    layout: JSONObject
    dockerfile: str
    buildContext: Dict[str, str]
    dockerfileStrict: bool
    dockerfileUnmapped: List[JSONObject]


class AgentConfig(TypedDict, total=False):
    """The body of ``PUT /v2/agents/:key`` (camelCase, as on the wire)."""

    prompt: str
    model: str
    instructions: str
    definition: str
    tools: List[ToolDefinition]
    mcpServers: List[McpServerConfig]
    builtins: List[str]
    builtinTools: Optional[List[str]]  # Includes camelrun.decide and camelrun.extract.
    skills: List[str]
    approvalRequired: List[str]
    queue: JSONObject
    repoId: Optional[str]
    branch: str
    spendLimitUsd: float
    idleTtlSeconds: int
    compactThresholdTokens: int
    compactOnIdle: Optional[JSONObject]
    dreaming: JSONObject
    browser: Optional[JSONObject]
    search: Optional[JSONObject]
    language: Optional[str]
    sandbox: Optional[SandboxConfig]
    # The default verify step of the agent's runs: a command or {command, timeoutSeconds?, env?, cwd?}.
    verify: Union[str, JSONObject, None]


class _AgentSummaryRequired(TypedDict):
    id: str
    key: str


class AgentSummary(_AgentSummaryRequired, total=False):
    """An agent as ``PUT``/``GET /v2/agents/...`` and ``GET /v2/agents`` return it."""

    verify: "RunVerifySpec"
    sandbox: SandboxConfig
    agentToken: str
    repoId: Optional[str]
    lineage: Optional[str]
    branch: str
    commit: str
    model: str
    instructions: str
    definition: Optional[str]
    skills: List[str]
    status: str
    activeRunId: Optional[str]
    messageCount: int
    lastRun: Optional["RunRecord"]
    created: bool
    createdAt: int
    updatedAt: int


# ---- Runs -----------------------------------------------------------------------------------


class RunError(TypedDict, total=False):
    code: str
    message: str


class RunUsage(TypedDict, total=False):
    inputTokens: int
    outputTokens: int
    cacheReadTokens: int
    cacheWriteTokens: int
    costUsd: float
    vmMs: int
    vmUsd: float
    vmMsByInstanceType: Dict[str, int]  # Named size or custom:<vcpu>:<memoryMib>:<diskMb>.
    agentMs: int
    webSearches: int
    webSearchUsd: float
    browserCalls: int
    browserMs: int
    browserUsd: float
    byok: bool


class RunToolCall(TypedDict, total=False):
    id: str
    name: str
    ok: bool


class _ApprovalIdentity(TypedDict):
    id: str


class ApprovalPerson(_ApprovalIdentity, total=False):
    name: str


class ApprovalPrompt(TypedDict, total=False):
    tool: str
    args: Any
    message: str
    summary: str
    person: ApprovalPerson


class HumanInput(TypedDict, total=False):
    """A pending approval or question that paused a run (``status: input_required``)."""

    id: str
    runId: str
    toolCallId: str
    kind: str
    type: str
    prompt: ApprovalPrompt | JSONObject | str
    status: str
    expiresAt: int
    approved: bool
    answer: Any


class OutputGrade(TypedDict, total=False):
    status: Literal["valid", "invalid", "unchecked"]
    attempts: int
    retries: int
    maxRetries: int
    errors: List[str]


class RunVerifySpec(TypedDict, total=False):
    """A run's verify step: a command run in the sandbox after the agent's turns (see API_V2.md).

    API reads return each key in ``env`` with ``"***"``; sending ``"***"`` back on agent or
    definition updates (or a run with the same ``command`` and ``cwd`` as the agent default)
    keeps the saved value.
    """

    command: str
    timeoutSeconds: int
    env: Dict[str, str]
    cwd: str


class RunVerification(TypedDict, total=False):
    """The verify step's result: ``status`` is passed, failed, timed_out, error or running."""

    status: str
    command: str
    startedAt: int
    durationMs: int
    exitCode: int
    stdout: str
    stderr: str
    stdoutBytes: int
    stderrBytes: int
    stdoutTruncated: bool
    stderrTruncated: bool
    error: Dict[str, str]


class _RunRecordRequired(TypedDict):
    id: str
    status: RunStatus


class RunRecord(_RunRecordRequired, total=False):
    """A run (``POST``/``GET /v2/agents/:idOrKey/runs...`` and ``POST /v2/runs``)."""

    agentId: str
    actor: str
    idempotencyKey: Optional[str]
    startedAt: int
    historyAfter: int
    text: str
    output: Any
    outputGrade: OutputGrade
    verify: RunVerifySpec
    verification: RunVerification
    batchedInto: Optional[str]
    inputs: List[HumanInput]
    toolCalls: List[RunToolCall]
    # At most 50 paths, package-manager and tool caches (node_modules, .git, the pnpm store, ...) left out.
    filesChanged: List[str]
    filesChangedCount: int
    filesChangedHidden: int
    filesChangedTruncated: bool
    usage: RunUsage
    error: Union[str, RunError, None]


# ---- Events and history ---------------------------------------------------------------------


class _AgentEventRequired(TypedDict):
    seq: int
    type: str


class AgentEvent(_AgentEventRequired, total=False):
    """One agent event. Append ``text_delta`` and replace the preview with ``data["text"]`` on ``text_reset``."""

    runId: Optional[str]
    data: Any
    createdAt: int


class EventsPage(TypedDict, total=False):
    """``GET /v2/agents/:idOrKey/events`` as JSON."""

    events: List[AgentEvent]
    nextAfter: int


class HistoryMessage(TypedDict, total=False):
    seq: int
    runId: Optional[str]
    role: str
    content: Any
    tokensEst: int
    createdAt: int


class HistoryPage(TypedDict, total=False):
    """``GET /v2/agents/:idOrKey/history``."""

    messages: List[HistoryMessage]
    compaction: Optional[JSONObject]
    nextAfter: int
    nextBefore: Optional[int]


# ---- Decisions, webhooks --------------------------------------------------------------------


class DecisionResult(TypedDict, total=False):
    """``POST /v2/decisions``."""

    choice: str
    confidence: float
    scores: Dict[str, float]
    costUsd: float
    model: str
    host: str
    fallbackFrom: List[JSONObject]


class WebhookDelivery(TypedDict):
    at: int
    eventId: str
    eventType: str
    ok: bool
    status: Optional[int]
    error: Optional[str]
    attempt: int
    durationMs: int


class WebhookEndpoint(TypedDict, total=False):
    id: str
    url: str
    events: List[str]
    enabled: bool
    secret: str
    createdAt: int
    lastDelivery: Optional[WebhookDelivery]
    lastSuccessAt: Optional[int]
    consecutiveFailures: int


class WebhookTestResult(TypedDict):
    delivery: WebhookDelivery


class WebhookEvent(TypedDict):
    """The signed envelope camelRun POSTs to a webhook endpoint."""

    id: str
    type: str
    tenantId: str
    createdAt: int
    data: JSONObject


# ---- Workflows & Swarms ---------------------------------------------------------------------

SwarmStatus = Literal["running", "completed", "failed", "cancelled"]
SwarmItemStatus = Literal["pending", "running", "completed", "failed", "cancelled", "skipped"]


class WorkflowRunResult(TypedDict, total=False):
    """``POST``/``GET /v2/agents/:idOrKey/workflows...``.

    A returned ``wf.run`` result includes ``collected`` host paths when requested.
    """

    workflowId: str
    scope: str
    status: str
    result: Any
    output: Any
    logs: List[str]
    stepsExecuted: int
    cachedSteps: int
    error: Optional[RunError]
    startedAt: int
    endedAt: Optional[int]


class SwarmProgress(TypedDict):
    total: int
    pending: int
    running: int
    completed: int
    failed: int
    cancelled: int
    skipped: int


class SwarmAggregateUsage(TypedDict, total=False):
    inputTokens: int
    outputTokens: int
    cacheReadTokens: int
    cacheWriteTokens: int
    costUsd: float
    vmMs: int
    agentMs: int


class SwarmItemInput(TypedDict, total=False):
    prompt: str
    input: Any
    target: Union[str, JSONObject]
    metadata: Optional[JSONObject]
    outputSchema: Optional[JSONObject]
    spendLimitUsd: float
    timeoutSeconds: int
    branch: str
    collect: List[str]
    collectTo: str
    fork: bool
    forkRepo: bool
    keepAgent: bool
    maxSteps: int


class SwarmItemRecord(TypedDict, total=False):
    index: int
    status: SwarmItemStatus
    metadata: Optional[JSONObject]
    agentId: Optional[str]
    agentKey: Optional[str]
    runId: Optional[str]
    text: Optional[str]
    output: Any
    summary: Optional[str]
    usage: Optional[RunUsage]
    costUsd: float
    branch: Optional[str]
    collected: List[str]
    filesChanged: List[str]
    error: Optional[RunError]
    startedAt: Optional[int]
    endedAt: Optional[int]


class SwarmSummary(TypedDict, total=False):
    id: str
    status: SwarmStatus
    idempotencyKey: Optional[str]
    target: Any
    concurrency: int
    progress: SwarmProgress
    costUsd: float
    spendLimitUsd: Optional[float]
    itemSpendLimitUsd: Optional[float]
    budgetExceeded: bool
    usage: SwarmAggregateUsage
    metadata: Optional[JSONObject]
    createdAt: int
    startedAt: int
    endedAt: Optional[int]
    cancelledAt: Optional[int]
    error: Optional[RunError]


class SwarmDetail(SwarmSummary, total=False):
    items: List[SwarmItemRecord]
    nextCursor: Optional[str]


class SwarmIndexEntry(TypedDict, total=False):
    id: str
    idempotencyKey: Optional[str]
    status: SwarmStatus
    totalItems: int
    completedItems: int
    failedItems: int
    costUsd: float
    createdAt: int
    endedAt: Optional[int]
