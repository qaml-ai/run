### Agents recover after a Pi storage error

An interrupted run could fail again on every new prompt. camelRun now retires
the failed turn when reopening the agent and keeps the conversation history.
The next prompt can run without retrying tools from the failed turn.

A nested tool call in `codemode` whose arguments exceed 4,000,000 bytes of
serialized JSON now returns a catchable error before the tool runs. Send
smaller chunks or pass a file path when the tool supports one.
