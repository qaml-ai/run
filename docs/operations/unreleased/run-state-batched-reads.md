### Workers: OpenAI Agents streams and run lists read each agent's runs in two queries

Listing an agent's runs (`GET /v2/agents/:key/runs`, and the same read behind the OpenAI Agents session stream, its
session views and the Claude Managed Agents session views) read each listed run and its inputs with two queries per
run, up to 64 runs. It now reads them all with two queries. The OpenAI Agents stream re-reads the runs on every
lifecycle event, so a streamed turn on a 40-turn session ran about 340 SQL statements instead of 1,340 and used about a
third less CPU (local workerd: 123 ms instead of 191 ms per turn; wall time 113 ms instead of 175 ms at the median).
The answers are unchanged.

#### Config changes

None.
