### Workers: a cold isolate starts about 5% faster

A cold Worker isolate (the front Worker's, and every Durable Object's after eviction) no longer loads the OpenAI
Agents facade or the AWS AgentCore layer, and no longer builds the voice API's, MCP input requests' and run
attachments' validation schemas, before its first request. Each loads or is built on first use. A cold isolate parses
about 236 KiB less code (4,298 KiB instead of 4,534 KiB), and its startup measured 174 ms instead of 184 ms (median of
11, interleaved with the previous build on one machine). Nothing changes in the API.

#### Config changes

None.
