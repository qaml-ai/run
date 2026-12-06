# A failed helper is a failed delegate call

When a child agent's run fails or is cancelled, `delegate` and `wait_agent` now return a tool error to the parent
agent: the child's error code and message come first (`Child agent 'helper' run run_... failed: spend_limit_exceeded:
...`), then the child's run record. The parent run's tool calls show the call with `ok: false`, and the model can
retry or report it. Before, the failed child came back as an ordinary result: the call showed `ok: true` and the
parent could finish as if its helpers had worked.
