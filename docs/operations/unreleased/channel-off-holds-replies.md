### A turned-off channel holds its replies without running nonstop

A Telegram, Slack or email channel that was turned off while it still had replies to send kept its Durable Object busy
without pause: every alarm found the replies due, sent nothing and armed itself again (V2-L21). This happened when a
run finished after the channel was turned off, or when camelRun turned the channel off because the platform revoked its
token. When a revoked token turned the channel off in the middle of sending, the replies queued after it were tried
anyway and marked failed.

Now a channel that is off keeps its queued replies, unchanged and counted as `pending` in its `summary`, and its alarm
leaves them out. Delivery stops at the next queued reply once the channel is off. Turning it back on, with
`PATCH /v2/channels/:id` and `status: "active"` or by replacing revoked credentials, sends them in order, however long
the channel was off.

The same kind of loop ran on channels that were on: a reply queued behind one waiting to retry armed the alarm for now
until that retry was due. The alarm now waits for the reply at the head of each conversation's queue.

Each channel object picks up the fix when it next updates, within 24 hours of the deploy. One that is already running
nonstop keeps doing so until then.
