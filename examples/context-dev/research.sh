#!/usr/bin/env bash
# The same agent over plain HTTP. Needs CAMELRUN_API_KEY, curl and jq.
set -euo pipefail
BASE=https://run.camelai.com; AUTH="Authorization: Bearer $CAMELRUN_API_KEY"

curl -sf -X PUT "$BASE/v2/agents/x-ctxdev-research" -H "$AUTH" -H "Content-Type: application/json" -d '{
  "model": "anthropic/claude-haiku-5-5",
  "instructions": "Answer with live web data from your tools. Cite source URLs.",
  "mcpServers": [{ "name": "context", "url": "https://mcp.context.dev/mcp",
                   "allowTools": ["web-search", "web-scrape"], "deferred": false }]
}' > /dev/null

curl -sf "$BASE/v2/agents/x-ctxdev-research/runs" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"prompt": "What did Cloudflare most recently announce about Durable Objects? Cite sources."}' |
  jq -r '.text, "tools: \(.toolCalls | map(.name) | join(", "))", "cost: $\(.usage.costUsd)"'
