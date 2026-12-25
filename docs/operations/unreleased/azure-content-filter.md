### Agents can continue after a rejected prompt

When a provider blocks a turn, camelRun leaves its prompt and tool rounds out
of later model requests and summaries. The original run and transcript stay
available. This also covers Azure Responses failures that supplied no error
or reason, regardless of output count. Completed answers stay in context.

Azure failure details include the response ID, output types and statuses,
token counts and filter results from both prompt and completion. They omit
prompt text, model output and tool arguments. A detection can explain an
otherwise opaque failure. An explicit service error still takes precedence
over an annotation alone. A failure without policy evidence stays a provider
error.
