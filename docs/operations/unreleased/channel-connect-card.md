### Channels: sign-in requests go privately to the person who asked

- When an MCP server asks the person to open a page (a URL elicitation, usually "connect your account"), channels no
  longer drop the link or let any text reply in the thread settle the request. On Slack, the person whose message
  started the turn gets a card only they can see (`chat.postEphemeral`, no new scope; their DM with the bot when Slack
  can't show it in the channel) with a link button and Done / Cancel, which accept or decline the request; the
  thread gets a neutral line without the link. Only that person may press them.
- In a DM the card is an ordinary message (an email shows the link; it is finished in the console or the API). Where nothing private is possible (a Telegram
  group), the group gets a notice without the link and a Cancel button; finish it in the console or the API.
- The link is shown only for an `https` URL and is never written to the channel's event log; the queued private part
  is blanked once sent.
- Core: adapters may declare `capabilities.privateSend` and implement `sendPrivate`; cards may carry a `link`.
