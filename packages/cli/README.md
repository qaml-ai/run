# @camelai/camelrun

The camelRun CLI for the v2 API: manage agents on [camelRun](https://run.camelai.com) from a terminal, a script or
CI.

```sh
npm install -g @camelai/camelrun        # or: npx @camelai/camelrun <command>
camelrun login                           # an API key (cr_live_…) from https://run.camelai.com/console
camelrun agents upsert support --instructions "Answer support questions briefly." --builtins web_search
camelrun run support "Which tickets look urgent?"
camelrun stream support "Summarize them"   # the reply as it is written
camelrun history support --limit 20
camelrun models
camelrun keys create --name ci
```

`agents upsert --config agent.json` takes the whole `PUT /v2/agents/:key` body (see the
[API](https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md)); flags override its fields.

Output is JSON when stdout is not a terminal (or with `--json`; `stream --json` prints one event per line, then
`{"type":"run","run":…}`). Exit code 2 means the run waits on a person.

Coding agents and MCP clients need no install: connect them to the hosted MCP server, `https://run.camelai.com/mcp`
(`claude mcp add --transport http camelrun https://run.camelai.com/mcp`).

> 2.x is for the v2 API. 0.x (`@camelai/camelrun@legacy-v1`) was the v1 CLI; the v1 API was retired on 2026-11-21.
