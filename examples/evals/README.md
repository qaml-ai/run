# Compare two support-triage models

This example stores three support tickets as a versioned eval set and runs each case twice per model. The two
variants use the same instructions. Gemma 4 31B (free) is the baseline and DeepSeek V4.1 Flash is the candidate. The
account-access case also uses DeepSeek V4.1 Flash as its rubric judge.

Use Bash, curl and jq. Set `CAMELRUN_API_KEY` to a tenant API key with `agent:read` and `agent:run`. Run the
script from the repository root.

```sh
./examples/evals/run.sh
```

Set `CAMELRUN_URL` to use another deployment. The default is `https://run.camelai.com`.

> This comparison requires added balance or an OpenRouter key. Starter credit on platform keys only covers
> `azure/gpt-6-luna`. See [OpenRouter pricing](https://openrouter.ai/models).

The script uploads [the set](support-triage.set.json), pins the returned version in
[the run request](ab-run.json), and polls the run until it reaches a terminal status. It prints the per-variant
summary, comparison and spend. Each invocation starts a new run with 12 planned trials and a shared $1 budget
for trials and judging. In-flight trials can finish after the budget stops new launches. Check `status` and
`partial` before comparing results.

See the full API and how to read the results in [Evals and offline A/B tests](../../v2/docs/EVALS.md).
