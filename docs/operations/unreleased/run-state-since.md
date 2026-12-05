### Workers: OpenAI Agents and Claude Managed Agents streams re-read only the runs that changed

An open session event stream re-reads the session's runs on every lifecycle event. It used to receive the whole
window (up to 64 finished runs plus the open ones) each time; it now receives only the runs changed since its last
read, and keeps the rest. A streamed OpenAI Agents turn on a 40-turn session used about 12% less CPU locally (158 ms
instead of 180 ms) and its wall time fell from 162 ms to 141 ms at the median; Managed Agents turns 8% less. Events are
unchanged.

#### Config changes

- Durable Object storage: `AgentDO`'s `runs` table gains `row_version`, and a `run_version` table and triggers on
  `runs` and `inputs` keep it current (added on first use).
