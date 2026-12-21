# Live A/B experiments

Use **Experiments** in the console to compare a keyed agent's current settings (control)
with a patch (candidate). Both arms take real turns, can call real tools and incur normal charges.
For an isolated comparison on fixed cases, use [offline evals](../../v2/docs/EVALS.md).

## Save and Test

Choose **New experiment**, enter the agent key in **Session key**, set
**Share of runs that get the change (%)** and paste a JSON patch into **The change (JSON)**.
Choose **Save draft**. The **Draft** receives no traffic. On hosted MCP, call `experiments` with
the same fields and `action: "save"`.

The equivalent REST draft request is `POST /v2/experiments` with this body.

```json
{
  "agentKey": "support",
  "candidatePercent": 50,
  "candidate": { "instructions": "Answer briefly. Finish with one concrete next step." }
}
```

The patch replaces supplied fields. It accepts `instructions`, `model`, `thinkingLevel`, `builtins`,
`builtinTools` (or `null` to clear the allowlist), `tools` and `skills`. Arrays replace the whole list.
Custom tools accept only `name`, `description` and `parameters`. Keep credentials out of patches.
The control follows the current agent configuration. Avoid editing the agent while comparing arms.

To **Test**, choose a saved eval set and enter a budget. This runs control and candidate
on separate workers. Tests are billed and prompt cases may call real tools. Traffic and stored
settings stay unchanged. Use `POST /v2/experiments/:id/test` or MCP action `test` with
`{"evalSet":"support","version":4,"budget":{"maxSpendUsd":1}}`. Follow the returned run ID
in Evals. A completed run marks the draft **Tested**, even if some cases failed their checks.

## Go live

Review the agent, replacement fields and share of actors, then confirm **Go live**.
Only one experiment can be **Live** on the agent. With REST, read `GET /v2/experiments/:id`
and send the returned `confirmation` as `confirm` to `POST /v2/experiments/:id/go-live`.
With MCP, use `get` then `go_live` with the same ID and confirmation. A stale review returns 409.

Send a stable `actor` on each `POST /v2/agents/support/runs` with a tenant key, for example
`{"actor":"session-42","prompt":"How do I change my plan?"}`. Use opaque identifiers.

- The split hashes the experiment ID and trimmed actor. It weights subjects, so the percentage of runs can differ.
  **All runs without an actor on that agent share one arm** because the fallback is the agent ID.
- The actor does not isolate history. Both arms share the agent's conversation, tools' side effects and workspace.
- Each submitted turn keeps its arm and candidate patch through queueing, retries and pauses.
  Experiment turns run individually. Steering an existing turn adds input to that turn.
  Stateless calls and runs on other agents are outside the experiment.

## Read results and decide

Use **Refresh** or `GET /v2/experiments/:id/results`. Results come from the run index, so recent turns
and late goal hits can take time to appear. Each arm reports finished runs (including cancellations),
completions, failures, runs with at least one goal hit, summed recorded cost and p50/p90 latency in ms.
Platform cost includes separately settled OpenRouter charges once the provider reports them.
With your own provider key, cost includes only recorded camelRun charges and covered usage.
Your provider bills you separately.
Latency uses nearest rank on available durations.

Rates use finished runs and show 95% Wilson intervals. Empty samples have no rate or interval.
“Not significant yet” (shown in the console as “Too early to call: the differences could still be
chance.”) means completion intervals overlap or an arm has no data. Disjoint intervals
are descriptive too. Repeated actors and shared history can correlate observations.
Check the sample counts and goals before deciding.

Choose **Stop** to end live assignment for new runs. Turns already submitted keep their arm.
A stopped experiment shows **Tested**. Check the sample counts before deciding whether to use it.
**Discard** closes a draft or stopped experiment and keeps results available.

## Apply or Undo

After Stop, **Apply** replaces the listed settings on this agent for all actors on future runs.
The experiment now shows **Applied**. **Undo apply** restores the replaced settings and leaves the
experiment stopped. Later edits invalidate Undo. Neither action reverses completed work or tool calls.

Read the experiment again before each action and confirm the exact patch and audience.
Send `confirm` as above with `POST /v2/experiments/:id/apply` or `POST /v2/experiments/:id/undo`
(MCP actions `apply` and `undo`). See the [API reference](../../v2/docs/API_V2.md#live-experiments).
