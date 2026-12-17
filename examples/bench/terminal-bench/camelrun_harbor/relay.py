"""The one tool the model sees, `shell`, and its relay into the Terminal-Bench task container.

The relay is the same for every shape and transport: it takes the model's arguments, runs the command with
Harbor's `environment.exec`, and returns `{ "content": [{ "type": "text", "text": ... }] }`. It adds nothing
of its own (no retries, no rewriting of commands). Anything smarter (persistent shells, background processes,
file editing) belongs in camelRun core tools, not here.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Protocol

TOOL_NAME = "shell"

# camelRun parks a WebSocket tool call for at most 5 minutes (docs/guides/tools.md); a command must finish, and
# its result reach camelRun, inside that window. The same cap applies to every transport so the tool is identical.
DEFAULT_TIMEOUT_SEC = 120
MAX_TIMEOUT_SEC = 280

# Output budget per call (characters). The head and the tail are kept; the middle is dropped with a marker.
MAX_OUTPUT_CHARS = 30_000
HEAD_CHARS = 10_000

TOOL_DESCRIPTION = (
    "Run a bash command in the task environment (a Linux container) and return its exit code and output "
    "(stdout and stderr). Each call starts a new `bash -c`: the working directory and environment variables do "
    "not carry over between calls, so pass `cwd` or chain commands with `&&`. "
    f"`timeout_sec` defaults to {DEFAULT_TIMEOUT_SEC} and is at most {MAX_TIMEOUT_SEC}; a command still running "
    "then is reported as timed out. A command that leaves a background process holding stdout open blocks until "
    "the timeout, so redirect a background process's output (`nohup cmd > log 2>&1 &`). "
    f"Output over {MAX_OUTPUT_CHARS} characters keeps its first {HEAD_CHARS} and last "
    f"{MAX_OUTPUT_CHARS - HEAD_CHARS} characters."
)

TOOL_PARAMETERS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "command": {"type": "string", "description": "The bash command to run."},
        "timeout_sec": {
            "type": "integer",
            "description": f"Seconds before the command is reported as timed out (default {DEFAULT_TIMEOUT_SEC}, at most {MAX_TIMEOUT_SEC}).",
        },
        "cwd": {"type": "string", "description": "Working directory (default: the task's working directory)."},
    },
    "required": ["command"],
    "additionalProperties": False,
}


class ExecResultLike(Protocol):
    stdout: str | None
    stderr: str | None
    return_code: int


class EnvironmentLike(Protocol):
    async def exec(self, command: str, cwd: str | None = None, env: dict[str, str] | None = None,
                   timeout_sec: int | None = None, user: str | int | None = None) -> ExecResultLike: ...


def truncate(text: str, limit: int = MAX_OUTPUT_CHARS, head: int = HEAD_CHARS) -> tuple[str, bool]:
    """Keep the first `head` and the last `limit - head` characters of `text`."""
    if len(text) <= limit:
        return text, False
    tail = limit - head
    dropped = len(text) - limit
    return f"{text[:head]}\n[... {dropped} characters truncated ...]\n{text[-tail:]}", True


@dataclass
class ShellCall:
    """What one call did, for the trace and the summary."""

    command: str
    cwd: str | None
    timeout_sec: int
    exit_code: int | None = None
    timed_out: bool = False
    error: str | None = None
    output_chars: int = 0
    truncated: bool = False
    duration_ms: int = 0
    text: str = ""
    extra: dict[str, Any] = field(default_factory=dict)


class ArgumentError(ValueError):
    pass


def parse_args(args: Any) -> tuple[str, int, str | None]:
    if not isinstance(args, dict):
        raise ArgumentError("shell: arguments must be an object with `command`")
    command = args.get("command")
    if not isinstance(command, str) or not command.strip():
        raise ArgumentError("shell: `command` must be a non-empty string")
    raw_timeout = args.get("timeout_sec")
    if raw_timeout is None:
        timeout = DEFAULT_TIMEOUT_SEC
    else:
        try:
            timeout = int(raw_timeout)
        except (TypeError, ValueError):
            raise ArgumentError("shell: `timeout_sec` must be an integer") from None
        if timeout < 1:
            raise ArgumentError("shell: `timeout_sec` must be at least 1")
        timeout = min(timeout, MAX_TIMEOUT_SEC)
    cwd = args.get("cwd")
    if cwd is not None and (not isinstance(cwd, str) or not cwd.strip()):
        raise ArgumentError("shell: `cwd` must be a non-empty string")
    return command, timeout, cwd


def format_output(exit_code: int | None, stdout: str, stderr: str, *, timed_out: bool, timeout_sec: int) -> str:
    parts: list[str] = []
    if timed_out:
        parts.append(f"timed out after {timeout_sec} s (the process may still be running in the container)")
    else:
        parts.append(f"exit code: {exit_code}")
    if stdout:
        parts.append(stdout if not stderr else f"--- stdout ---\n{stdout}")
    if stderr:
        parts.append(f"--- stderr ---\n{stderr}")
    if not stdout and not stderr and not timed_out:
        parts.append("(no output)")
    return "\n".join(parts)


def tool_content(text: str) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": text}]}


async def run_shell(environment: EnvironmentLike, args: Any,
                    clock: Callable[[], float] = time.monotonic) -> ShellCall:
    """Run one `shell` call in the task container. Never raises for command failures: they are results."""
    command, timeout, cwd = parse_args(args)
    call = ShellCall(command=command, cwd=cwd, timeout_sec=timeout)
    started = clock()
    stdout = stderr = ""
    try:
        # Harbor's own timeout raises RuntimeError("Command timed out ..."); a slightly longer asyncio bound
        # guards environments whose exec ignores timeout_sec.
        result = await asyncio.wait_for(
            environment.exec(command, cwd=cwd, timeout_sec=timeout), timeout=timeout + 15
        )
        stdout, stderr = result.stdout or "", result.stderr or ""
        call.exit_code = result.return_code
    except asyncio.TimeoutError:
        call.timed_out = True
    except RuntimeError as err:
        if "timed out" in str(err).lower():
            call.timed_out = True
        else:
            call.error = f"{type(err).__name__}: {err}"
    except Exception as err:  # the environment failed, not the command: tell the model, keep the run going
        call.error = f"{type(err).__name__}: {err}"
    call.duration_ms = int((clock() - started) * 1000)
    if call.error is not None:
        text = f"shell failed to run the command: {call.error}"
    else:
        text = format_output(call.exit_code, stdout, stderr, timed_out=call.timed_out, timeout_sec=timeout)
    call.output_chars = len(stdout) + len(stderr)
    call.text, call.truncated = truncate(text)
    return call


ShellHandler = Callable[[str, Any], Awaitable[dict[str, Any]]]
