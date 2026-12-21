### The console keeps agent settings and drafts while it creates, saves and moves

Five console fixes (#1453):

- **Get started's playground** is read by key (`GET /v2/agents/playground`) before the first message. It is no longer
  looked up in the agent list, which holds only the 200 most recently active agents. Only a confirmed 404 sets it up
  with the starter instructions and no tools. An existing playground's setup is never replaced, and a failed lookup
  shows its error. Sends that start together in one console share one lookup. Two tabs can still both see the 404
  until the API can create only if absent (#1403), and both then write the same starter setup.
- A session's **Settings** tab keeps what you type while a save, or the reload after it, is on its way. A saved field is
  cleared from the draft only while it still holds the value that was sent. Later edits stay visible and unsaved,
  and leaving still asks first.
- **New session** (started with **Start from an agent** and customized) sends `model: "camelrun/default"` for Account default and
  `instructions: ""` for cleared instructions. Omitting them took the definition's values. The three snippets in
  "Create from code" show the same body. A definition used as it is, or a blank start, still omits them.
- **New session** while creating: Cancel is off until creating finishes, and a sheet's explicit close honours a save
  on its way, as Escape already did. A lookup that answers after the sheet has closed no longer creates the agent.
- **Back and Forward with unsaved edits**: each console entry carries its place in `history.state`. A blocked move
  is undone with `history.go(-delta)`, so Keep editing keeps the entries after it, and Discard replays the original
  move instead of assuming Back. Pages that tidy their address now keep `history.state`.
