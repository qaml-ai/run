# Live A/B experiments

Use **Experiments** in the console to compare a keyed agent's current settings (control)
with a patch (candidate). Both arms take real turns, can call real tools and incur normal charges.
For an isolated comparison on fixed cases, use [offline evals](../../v2/docs/EVALS.md).

## Start a split

Choose **New experiment**, enter the agent key, set the candidate percentage and paste a JSON patch.
Save the draft, review it, then choose **Start**. With Hosted MCP, call `experiments` with the same fields
and `action: "create"`, then `{ "action": "start", "id": "<returned id>" }`.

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

Call `POST /v2/experiments/:id/start`. Only one experiment can run on the agent at a time.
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
“Not significant yet” means completion intervals overlap or an arm has no data. Disjoint intervals
are descriptive too. Repeated actors and shared history can correlate observations.
Check the sample counts and goals before deciding.

Choose **Stop** to return new runs to the agent's settings. **Promote** explicitly writes the patch to
the current agent after stopping. It can overwrite later edits to those fields. **Discard** closes a
draft or stopped experiment without changing the agent. Results stay readable. Nothing promotes automatically.
See the [API reference](../../v2/docs/API_V2.md#live-experiments) for all actions.
