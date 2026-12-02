### A prefetched model key only reaches its own provider

When a run starts over HTTP, the account's own model key is read ahead and handed to the agent with the run. The
agent used it whenever both sides named the same model string, even an alias such as `camelrun/fast` or
`camelrun/default`, and then decided by itself which provider the key was for. While a deploy rolls out, the two can
run different code and a different default model, so one provider's key could be sent to another provider (V2-L9).

The key is now labelled with the concrete model id it was read for (`openrouter/meta/muse-ember`, never
`camelrun/fast`). The agent uses it only when that id, the model key set and the key's own provider all match what it
resolved itself; otherwise it reads the key again for its own provider. Nothing changes for callers, and there are no
config changes.
