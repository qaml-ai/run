### Email replies answer approvals; replies to closed requests are messages

- An email reply now answers an approval. The approval email says "Reply yes or no.", but the channel read the reply's
  subject line as its first words, so a `yes` never matched and the reply went to the agent as a new message instead
  (on an owner-only channel, that cancelled the approval). The channel now reads only the reply's new text, for
  approvals and for answers to questions, which no longer start with the `Subject:` line.
- A reply in the thread to a request that was already answered elsewhere (the console,
  `POST /v2/agents/:idOrKey/inputs/:inputId`) or has expired now goes to the agent as a new message. Before, it got
  "That request could not be answered (input_already_resolved)." until the run ended. A tap on such a request's button
  says "This request is no longer open." The event log records `input` `closed` with the reason.
