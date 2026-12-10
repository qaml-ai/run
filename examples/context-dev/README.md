# Live web research with Context.dev (keyless)

A camelRun agent that searches and scrapes the live web through
[Context.dev](https://context.dev)'s hosted MCP server, `https://mcp.context.dev/mcp`.
No Context.dev account or key is needed: without an `Authorization` header, `web-search` and `web-scrape` work
with their basic options. They are rate limited and never billed.

```sh
cd examples/context-dev
npm install
export CAMELRUN_API_KEY=cr_live_...   # https://run.camelai.com/console
npx tsx research.ts                   # or: ./research.sh (curl + jq, first question only)
```

`research.ts` upserts the agent `x-ctxdev-research`, asks it one question that needs search and one that needs a
scrape, and prints each answer with the Context.dev calls it made, the time, the tokens and the cost.
Upserting again reuses the same agent, with its history. To remove it, run
`curl -X DELETE https://run.camelai.com/v2/agents/x-ctxdev-research -H "Authorization: Bearer $CAMELRUN_API_KEY"`.

What we measured on 2026-12-07 against https://run.camelai.com with `anthropic/claude-haiku-5-5`, over 4 runs of
this exact file:

| Question | Time | Input / output tokens | Cost |
| --- | --- | --- | --- |
| Search: latest Durable Objects news | 9.9–17.3 s | 17.8k–34.3k / 0.9k–1.4k | $0.0010–$0.0018 |
| Scrape: DO release notes, 3 newest | 4.8–5.3 s | 23.8k–31.0k / 0.6k–0.7k | $0.0011–$0.0019 |

Notes:

- Every MCP tool runs inside the model's `codemode` scripts, so `run.toolCalls` lists `codemode`. The example reads
  the run's events to show the `context__web_*` calls those scripts made.
- `allowTools` keeps the two keyless tools. The server lists 51 tools, and Context.dev's docs say the others need a
  key or sign-in. Called directly, `get-brand` and `web-crawl` answered HTTP 401. When the agent called `get-brand`,
  the model saw only `MCP server requires authentication`.
- Context.dev's tool descriptions recommend `highlightsOptions`, which keyless requests can't use. In our runs the
  model usually tried it first, got `KEYLESS_OPTION_REQUIRES_KEY`, and retried with basic options. The refusal text
  asks the model to mention Context.dev's free signup in its answer, so some answers end with that link.
- Context.dev cuts a response at 80,000 characters (`_context_mcp.truncated: true`). Large pages come back as
  their first part.
- Context.dev's docs say keyless is for trying the API and for an agent's own session, not for production traffic.
  For production, create a Context.dev key and pass it in `headers: { Authorization: "Bearer ..." }` on the
  `mcpServers` entry. That unlocks every tool and option. We did not test the key path.
