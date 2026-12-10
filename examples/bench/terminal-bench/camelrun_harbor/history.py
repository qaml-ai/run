"""camelRun run history -> model-turn records and a Harbor ATIF trajectory.

History messages come from `GET /v2/agents/:key/history` (`{seq, runId, role, content, createdAt}`, where
`content` is `{text?, thinking?, toolCalls?: [{id, name, args}]}` for an assistant message and
`{toolCallId, toolName, text}` for a tool result).
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from .relay import TOOL_DESCRIPTION, TOOL_NAME, TOOL_PARAMETERS


def _iso(ms: Any) -> str | None:
    if not isinstance(ms, (int, float)):
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat()


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        t = content.get("text")
        if isinstance(t, str):
            return t
        if isinstance(t, list):
            return "\n".join(p.get("text", "") for p in t if isinstance(p, dict))
    return ""


def run_messages(messages: list[dict[str, Any]], run_id: str) -> list[dict[str, Any]]:
    return [m for m in messages if isinstance(m, dict) and m.get("runId") == run_id]


def model_turns(messages: list[dict[str, Any]], max_text: int = 4000) -> list[dict[str, Any]]:
    """One record per assistant message: what the model said and which tools it called."""
    out = []
    for m in messages:
        if m.get("role") != "assistant":
            continue
        c = m.get("content") if isinstance(m.get("content"), dict) else {}
        calls = c.get("toolCalls") or []
        out.append({
            "seq": m.get("seq"),
            "created_at_ms": m.get("createdAt"),
            "text": _text(c)[:max_text],
            "thinking_chars": len(c.get("thinking") or "") if isinstance(c.get("thinking"), str) else 0,
            "tool_calls": [{"id": tc.get("id"), "name": tc.get("name"), "args": tc.get("args")} for tc in calls if isinstance(tc, dict)],
        })
    return out


def atif_trajectory(messages: list[dict[str, Any]], *, session_id: str | None, agent_name: str, agent_version: str,
                    model: str, usage: dict[str, Any] | None, extra: dict[str, Any] | None = None) -> dict[str, Any]:
    steps: list[dict[str, Any]] = []
    last_agent: dict[str, Any] | None = None
    for m in messages:
        role = m.get("role")
        c = m.get("content")
        if role == "user":
            steps.append({"source": "user", "message": _text(c), "timestamp": _iso(m.get("createdAt"))})
            last_agent = None
        elif role == "assistant":
            cd = c if isinstance(c, dict) else {}
            step: dict[str, Any] = {"source": "agent", "model_name": model, "message": _text(cd), "timestamp": _iso(m.get("createdAt"))}
            if isinstance(cd.get("thinking"), str) and cd["thinking"]:
                step["reasoning_content"] = cd["thinking"]
            calls = [tc for tc in (cd.get("toolCalls") or []) if isinstance(tc, dict)]
            if calls:
                step["tool_calls"] = [{"tool_call_id": str(tc.get("id")), "function_name": str(tc.get("name")),
                                       "arguments": tc.get("args") if isinstance(tc.get("args"), dict) else {}} for tc in calls]
            steps.append(step)
            last_agent = step
        elif role == "tool":
            cd = c if isinstance(c, dict) else {}
            result = {"source_call_id": cd.get("toolCallId"), "content": _text(cd)}
            if last_agent is None:
                continue
            last_agent.setdefault("observation", {"results": []})["results"].append(result)
    for i, s in enumerate(steps, start=1):
        s["step_id"] = i
        if s.get("timestamp") is None:
            s.pop("timestamp", None)
    u = usage or {}
    return {
        "schema_version": "ATIF-v1.6",
        "session_id": session_id,
        "agent": {
            "name": agent_name, "version": agent_version, "model_name": model,
            "tool_definitions": [{"type": "function", "function": {"name": TOOL_NAME, "description": TOOL_DESCRIPTION, "parameters": TOOL_PARAMETERS}}],
        },
        "steps": steps,
        "final_metrics": {
            "total_prompt_tokens": u.get("inputTokens"),
            "total_completion_tokens": u.get("outputTokens"),
            "total_cached_tokens": u.get("cacheReadTokens"),
            "total_cost_usd": u.get("costUsd"),
            "total_steps": len(steps),
        },
        **({"extra": extra} if extra else {}),
    }
