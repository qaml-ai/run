### Workers: a just-used agent stays resident while its workspace does

Cloudflare evicts an idle Durable Object after a minute or two, and bringing an evicted agent back cost its next run
350-600 ms (up to 1.8 s) before any camelRun code ran. When a run ends and the agent's workspace stays up after its
last command (the 300-second active idle timeout of funded accounts), the agent now keeps itself resident for the same
window with an alarm every 30 seconds, so a follow-up run starts at once. Never longer than 6 minutes after a run; no
alarm for a window of 60 seconds or less (new accounts), which the platform covers anyway. The cost (Durable Object
duration while resident, about $0.0005 per window) is the platform's.

#### Config changes

None. Durable Object storage: the agent's alarm jobs gain `camelrun:keep_resident` (an older release drops it).
