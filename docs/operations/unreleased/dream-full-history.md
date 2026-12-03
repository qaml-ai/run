### Dreaming reads the whole history, and agents are told about MEMORY.md

`POST /v2/agents/:id/dream` (and scheduled dreaming) now folds every message it has not seen yet into
`/workspace/MEMORY.md`, oldest first, in chunks sized to the model's window, including turns compaction removed from
the agent's context. Before, a dream read only the newest 100 messages and the last compaction summary, so what
compaction dropped never reached the file. A pass makes at most 8 model requests and says whether history remains
(`chunks`, `consolidatedThrough`, `remaining`); each request is billed. Once a dream has written the file, agents with
`files`, `bash` or `codemode` get one constant system prompt line telling them it exists.
