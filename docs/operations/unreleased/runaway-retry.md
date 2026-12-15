When a model loops in tool arguments, text or reasoning, camelRun stops that response and retries
the same request up to twice. The discarded attempts count toward usage and run limits. Their tool
calls never execute. Agent streams emit `runaway.retry` with the offset where replacement text begins.
