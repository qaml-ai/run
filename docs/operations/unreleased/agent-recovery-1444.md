### Agent recovery keeps answers, slots, batches and child budgets across restarts

- An answer to `ask_human` or an approval sent while the account is at its concurrency limit now fails with
  `429 concurrency_limit_exceeded` and leaves the input pending, so the same answer can be sent again. Before, the
  input was marked resolved before the slot was taken back, and the retry got `409 input_already_resolved` while the
  run waited forever. `input_resolved` is now sent after the run resumes and pi has the answer. Two answers sent at
  the same moment: the second gets `409 input_answer_in_progress`.
- Aborting an agent with a turn still queued releases that turn's concurrency slot. Before, it stayed held for up to
  ten minutes and could block another agent from starting.
- A batched turn (`queue.mode: "batch"`) whose agent restarted before the batch started now still reaches the model
  with its prompt and files. Before, it could report the leader's answer as its own.
- A delegated child whose parent restarted before the child was created now gets the budget the parent set aside for
  it. Before, it could start with a $0 limit.
- During a rollout, an agent's first workspace stays attached to the agent when the agent is later updated by key.
