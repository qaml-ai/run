### Webhook events are checked; HTTP channel status and channel event retention fixed

`POST /v2/webhooks` now refuses an `events` that is not an array of event type strings, with `400 invalid_request`
(V2-L20). Leaving it out, `null` and `[]` still mean every event, and a valid list is stored as sent. Before, a string
or an array with any entries was stored as sent, and a string such as `"run.completed"` made every delivery for the
account fail: each event was retried, and the account's other webhooks got it again on every retry. Webhooks stored
that way now work. A string is read as the one event type it names, an array keeps its non-blank strings, and a
webhook whose `events` is anything else gets nothing while the others are delivered; a log line names its id. `GET /v2/webhooks` shows `events: null`
for such a webhook: delete it and add it again.

`PATCH /v2/channels/:id` with `status: "disabled"` on an `http` channel is now `400 invalid_request`. That status was
stored but never checked, so a disabled HTTP channel kept taking requests, and `status: "active"` could not turn it
back on. HTTP channels already set to `disabled` still take requests; `status: "active"` now sets them back to `active`
and clears `statusReason`. To stop an HTTP channel, delete it or stop sending to its URL.

A channel's event log keeps 14 days, but a quiet channel kept its rows longer: its daily cleanup ran only while
deduplication rows (7 days) remained, and some writes logged rows without arming it. Each channel now keeps the cleanup
armed while it holds anything to expire, and a write that logs a row deletes expired rows and arms it.
`GET /v2/channels/:id/events` and the `uncertain` and `failed` counts in a channel's `summary` leave out anything older
than 14 days, so a quiet channel's answer is right before it next wakes. Nothing wakes every channel at deploy: each
one cleans up on its own next alarm or write.

The `POST /v2/webhooks` check and the HTTP channel status apply as soon as the Worker is deployed. Durable Objects
update within 24 hours. A run's events stop failing once either the account object or the agent object that sends
them has updated; until its account object updates, `GET /v2/webhooks` returns `events` as stored; until a channel
object updates, it cleans up as before.
