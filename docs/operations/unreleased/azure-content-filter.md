### Agents can continue after a rejected prompt

When a provider blocks a turn, camelRun leaves its prompt and tool rounds out
of later model requests and summaries. The original run and transcript stay
available. This also covers earlier Azure failures that reported no error
details, a failed status and one output item.

Azure errors now show the response ID and any reported filter verdict,
source and category. An unexplained failure alone remains a provider error.
