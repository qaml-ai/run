"""Typed workflow script helpers for camelRun v2 (``POST /v2/agents/:id/workflows``)."""

from __future__ import annotations

import json
from typing import Any, Mapping, Optional, Sequence, Union


def workflow_map_script(
    target: Union[str, Mapping[str, Any]],
    items: Sequence[Any],
    *,
    concurrency: Optional[int] = None,
    settle: Optional[bool] = None,
    output_schema: Optional[Mapping[str, Any]] = None,
    spend_limit_usd: Optional[float] = None,
    timeout_seconds: Optional[int] = None,
    branch: Optional[str] = None,
    collect: Optional[Sequence[str]] = None,
    collect_to: Optional[str] = None,
    fork: Optional[bool] = None,
    keep_agent: Optional[bool] = None,
    max_steps: Optional[int] = None,
) -> str:
    """Build a deterministic JS workflow script that maps ``items`` over ``target`` via ``wf.map`` + ``wf.run``."""
    run_opts: dict[str, Any] = {}
    if output_schema is not None:
        run_opts["outputSchema"] = dict(output_schema)
    if spend_limit_usd is not None:
        run_opts["spendLimitUsd"] = spend_limit_usd
    if timeout_seconds is not None:
        run_opts["timeoutSeconds"] = timeout_seconds
    if branch is not None:
        run_opts["branch"] = branch
    if collect is not None:
        run_opts["collect"] = list(collect)
    if collect_to is not None:
        run_opts["collectTo"] = collect_to
    if fork is not None:
        run_opts["fork"] = fork
    if keep_agent is not None:
        run_opts["keepAgent"] = keep_agent
    if max_steps is not None:
        run_opts["maxSteps"] = max_steps

    map_opts: dict[str, Any] = {}
    if concurrency is not None:
        map_opts["concurrency"] = concurrency
    if settle is not None:
        map_opts["settle"] = settle

    return "\n".join(
        [
            f"const __target = {json.dumps(target)};",
            f"const __items = {json.dumps(list(items))};",
            f"const __runOpts = {json.dumps(run_opts)};",
            f"const __mapOpts = {json.dumps(map_opts)};",
            "return await wf.map(__items, (item, _idx, w) => w.run(__target, item, __runOpts), __mapOpts);",
        ]
    )
