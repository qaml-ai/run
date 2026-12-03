"""camelRun v2 Python SDK.

>>> from camelai_run import CamelRun
>>> client = CamelRun()  # reads CAMELRUN_API_KEY
>>> agent = client.agents.upsert("support", model="openrouter/meta/muse-ember", instructions="Be concise.")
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
    DecisionResult,
    EventsPage,
    HistoryMessage,
    HistoryPage,
    HumanInput,
    McpServerConfig,
    Model,
    OutputGrade,
    RunError,
    RunRecord,
    RunStatus,
    RunUsage,
    TenantInfo,
    ToolDefinition,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookEvent,
    WebhookTestResult,
)
from ._version import __version__
from ._webhooks import compute_signature, verify_webhook

__all__ = [
    "AgentConfig",
    "AgentEvent",
    "AgentHandle",
    "AgentSummary",
    "ApiToken",
    "AsyncAgentHandle",
    "AsyncCamelRun",
    "AsyncRunStream",
    "CamelRun",
    "CamelRunError",
    "DecisionResult",
    "EventsPage",
    "HistoryMessage",
    "HistoryPage",
    "HumanInput",
    "McpServerConfig",
    "Model",
    "OutputGrade",
    "RunError",
    "RunRecord",
    "RunStatus",
    "RunStream",
    "RunUsage",
    "TERMINAL_EVENT_TYPES",
    "TenantInfo",
    "ToolDefinition",
    "WebhookDelivery",
    "WebhookEndpoint",
    "WebhookEvent",
    "WebhookTestResult",
    "WebhookVerificationError",
    "__version__",
    "compute_signature",
    "verify_webhook",
]
