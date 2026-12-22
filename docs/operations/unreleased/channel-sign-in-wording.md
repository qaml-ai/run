### Channels: sign-in messages say what the person can do next

When an agent on Slack, Telegram or email needs someone to connect an account and the sign-in page can't reach them, the
message no longer sends them to the camelRun console, which can't finish a sign-in for them.

- **Slack and Telegram**: the notice says whether the page couldn't be sent, may not have arrived, or has a link that
  can't be used there, and what to press. On Telegram it says to press Start in a private chat with the bot, the usual
  reason it can't write to someone.
- **Email**: a sign-in can't be finished by email, so the notice says to contact the team that runs the agent, and that
  replies wait until the request is closed. Stop the run in the console, or decline the request with
  `POST /v2/agents/:id/inputs/:inputId` and `{ "approved": false }`.
- **Done or Cancel that doesn't go through** (the account at its limit of busy agents, the agent out of reach) no longer
  takes the buttons away while the agent still waits. The card stays, and the person is told, privately, to press again
  in a minute. When the request really is over, the card says so and to ask again.

Who may finish a sign-in, and where its page is sent, are unchanged. Core: `ackAction` takes `tell`, which shows a text
only to the person who pressed and leaves the message alone.
