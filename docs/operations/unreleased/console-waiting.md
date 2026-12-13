### The console stops calling waiting agents "Needs you"

An agent whose latest run paused for a reply now reads **Waiting**, in muted words like Idle, instead of a Needs input
badge: the reply is usually someone else's to give (the person in a channel conversation, a user of the account's app).
It left the Needs you panel on Overview, the Agents list's Needs you line and filter, and the count on the sidebar's
Agents item, which now counts only the agents whose latest run failed.

- Overview now opens on its four figures (Spend · 30 days, Model calls today, Running now, Failed · 24h), with no
  panel above them. Failures are said once there, in Failed · 24h and its "Show them" link to Agents › Failed · 24h;
  in the Agents panel a failed agent keeps its place by last run, which reads "Model error · 2m ago".

- Overview's Agents panel links "N waiting for a reply" to the Agents list's new **Waiting** filter (`?show=waiting`;
  the old `?show=needs-you` opens it). There, each agent shows its question and who's expected to reply ("You or your
  app replies", "Your app's user replies", "Sender replies in Slack"), read from the run's `actor`; a channel's waiting conversations
  fold into one row per channel, as quiet ones do under All.
- On an agent's Chat, the waiting card says what it asks, who replies and until when ("With no reply by Dec 25, 1:44
  PM, it goes on without one"), shows the agent's suggested replies as buttons, and offers Reply or Approve only where
  the console may: at once when no one was named, behind "Reply here instead" in a channel conversation, and not for a
  user the app named (the API refuses that). Typing a message while a question is open says that sending cancels it.
- Channel activity reads Waiting for a message whose run asked something (Received for one not yet started), and the
  webhook event `run.input_required` is labelled "Run waiting for a reply".

No API changes. The console reads `GET /v2/agents/:id/inputs` for each waiting row it shows, in place of that row's
last-message read.
