"""camelRun v2 Python SDK.

>>> from camelai_run import CamelRun
>>> client = CamelRun()  # reads CAMELRUN_API_KEY
>>> agent = client.agents.upsert("support", model="azure/gpt-6-luna", instructions="Be concise.")
>>> run = agent.run("Hello")
>>> print(run["text"])
"""

from ._async_client import AsyncAgentHandle, AsyncCamelRun, AsyncRunStream
from ._client import AgentHandle, CamelRun, RunStream
from ._errors import CamelRunError, WebhookVerificationError
from ._sse import TERMINAL_EVENT_TYPES
from ._types import (
    AgentConfig,
    AgentEvent,
    AgentSummary,
    ApiToken,
    ApprovalPerson,
    ApprovalPrompt,
    CustomSandboxInstanceType,
    DecisionResult,
    EventsPage,
    HistoryMessage,
    HistoryPage,
    HumanInput,
    McpServerConfig,
    Model,
    OtelExportView,
    OutputGrade,
    RunError,
    RunRecord,
    RunStatus,
    RunUsage,
    SandboxConfig,
    SandboxInstanceType,
    SwarmAggregateUsage,
    SwarmDetail,
    SwarmIndexEntry,
    SwarmItemRecord,
    SwarmItemStatus,
    SwarmProgress,
    SwarmStatus,
    SwarmSummary,
    TenantInfo,
    ToolDefinition,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookEvent,
    WebhookTestResult,
    WorkflowRunResult,
)
from ._version import __version__
from ._webhooks import compute_signature, verify_webhook
from ._workflows import workflow_map_script

__all__ = [
    "AgentConfig",
    "AgentEvent",
    "AgentHandle",
    "AgentSummary",
    "ApiToken",
    "ApprovalPerson",
    "ApprovalPrompt",
    "AsyncAgentHandle",
    "AsyncCamelRun",
    "AsyncRunStream",
    "CamelRun",
    "CamelRunError",
    "CustomSandboxInstanceType",
    "DecisionResult",
    "EventsPage",
    "HistoryMessage",
    "HistoryPage",
    "HumanInput",
    "McpServerConfig",
    "Model",
    "OtelExportView",
    "OutputGrade",
    "RunError",
    "RunRecord",
    "RunStatus",
    "RunStream",
    "RunUsage",
    "SandboxConfig",
    "SandboxInstanceType",
    "SwarmAggregateUsage",
    "SwarmDetail",
    "SwarmIndexEntry",
    "SwarmItemRecord",
    "SwarmItemStatus",
    "SwarmProgress",
    "SwarmStatus",
    "SwarmSummary",
    "TERMINAL_EVENT_TYPES",
    "TenantInfo",
    "ToolDefinition",
    "WebhookDelivery",
    "WebhookEndpoint",
    "WebhookEvent",
    "WebhookTestResult",
    "WebhookVerificationError",
    "WorkflowRunResult",
    "__version__",
    "compute_signature",
    "verify_webhook",
    "workflow_map_script",
]
