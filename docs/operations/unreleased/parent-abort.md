### Cancelling a parent stops its background children

Aborting a parent now stops its outstanding child runs and their shell commands, including children started
with `spawn_agent` and follow-ups started with `send_message`. A `wait_agent` timeout still leaves the child
running. Cancelling a later run that only waited on the child leaves it running too.
