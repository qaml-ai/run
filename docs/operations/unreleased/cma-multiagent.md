### Claude Managed Agents: multiagent sessions on the delegate builtin

- **`multiagent` is supported for the subagents roster.** `POST /anthropic/v1/agents` takes `multiagent_20261001`
  (and the older `coordinator` type), stores it with the vendor's defaults, pins each rostered agent's version at save
  time and merges updates member by member. It was a 400. Dynamic workflows (on by default on that type, so send
  `workflows: {"type": "disabled"}`), the advisor, and roster members with custom tools or `always_ask` tools stay
  explicit 400s, as does a multiagent session in an environment with packages.
- **Sessions delegate.** A session's camelRun agent gets the `delegate` builtin restricted to one definition per roster
  entry (`<agent key>_a<i>`, `_self`, `_inline`), which the session deletes when it is deleted. The coordinator's
  delegate calls show as `session.thread_created`, `agent.thread_message_sent`, `agent.thread_message_received` and the
  child's `session.thread_status_*` on the primary stream and event list; `GET …/threads` lists the child threads, and
  each child thread's `…/events` and `…/stream` are its own. `user.interrupt` takes `session_thread_id`.
- **Importer.** An imported agent keeps its `multiagent` roster; dynamic workflows and the advisor are turned off and
  reported as dropped.
- **Native `/v2`: `delegateRoster`.** An agent may set `delegateRoster: { definitions, inline }` to let `delegate` and
  `spawn_agent` start only those definitions (`model` and `key` refused, `instructions` only for the inline one).
  Under a roster a child's handle and key are derived from the run and tool call. A definition's own `builtinTools`
  now apply to a child made from it (before, a definition with `builtins` gave its child every tool of those suites).

Docs: `v2/docs/compat/anthropic-managed-agents.md` (Multiagent sessions). Tests:
`v2/tests/anthropic-compat-multiagent.test.ts`.
