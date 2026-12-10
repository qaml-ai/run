### Slack: :eyes: on receipt, a lasting status line, and a Stop button

- A Slack message that starts a run gets an :eyes: reaction right away; it comes off when the reply starts. Apps
  without the new `reactions:write` scope keep working without it (the first `missing_scope` turns reactions off for
  that channel until it is saved again). New manifest links include the scope.
- The thread status ("is thinking…", "is using <tool>…") is set again every 90 seconds while a run works without
  streaming, so it no longer disappears after Slack's two-minute timeout, and it shows the latest tool.
- A run still working after about 5 seconds gets a "Working on it…" message with a Stop button, deleted when the run
  ends. Stop cancels the run through the normal run-cancel path; only the person who asked, the owner or an approver
  can press it, and the message then reads "Stopped by <name>.".
- Core: adapters may implement `react` and set the `stopControl` capability; other channels are unchanged.
