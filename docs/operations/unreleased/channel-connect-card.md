### Channels: sign-in requests go privately to the person who asked

- When an MCP server asks the person to open a page (a URL elicitation, usually "connect your account"), channels no
  longer drop the link or let any text reply in the thread settle the request. On Slack, the person whose message
  started the turn gets a card only they can see (`chat.postEphemeral`, no new scope; their DM with the bot when Slack
  can't show it in the channel) with a link button and Done / Cancel, which accept or decline the request; the
  thread gets a neutral line without the link. Only that person may press them, and their own messages wait behind
  the sign-in instead of cancelling it.
- Telegram sends the card to the person's private chat with the bot. Email never carries the page (a thread can have
  several participants): answer the request with `POST /v2/agents/:id/inputs/:inputId`.
- The link is shown only for an `https` URL, is never written to the channel's event log, and is dropped from the
  delivery queue once sent, failed, or no longer needed.
- Core: adapters may declare `capabilities.privateSend` and implement `sendPrivate` (addressed to the user, never the
  conversation); cards may carry a `link`; `ackAction` takes `replace` to replace a private card after a press.
