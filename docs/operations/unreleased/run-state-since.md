### Workers: OpenAI Agents and Claude Managed Agents streams receive only the runs that changed

An open session event stream re-reads the session's runs on every lifecycle event. It used to receive the whole
window (up to 64 finished runs plus the open ones) each time; it now receives only the runs that changed since its
last read, and keeps the rest. The agent compares each run with what it saw last, in memory: nothing more is written.
A streamed OpenAI Agents turn on a 40-turn session used 6-13% less CPU locally. Events are unchanged.

#### Config changes

None.
