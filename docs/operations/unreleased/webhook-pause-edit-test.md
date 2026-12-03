### Webhooks can be paused, changed and sent a test event

`PATCH /v2/webhooks/:id` changes a webhook's `url`, `events` and `enabled` (V2-L19). Until now a webhook could only be
deleted and added again, which also gave it a new secret. `enabled: false` pauses it: it gets nothing, retries of
earlier events included, and an event that skipped it is not sent to it later. `enabled: true` resumes it. A new URL
resets the delivery status, which described the old URL; the signing secret stays the same.

`POST /v2/webhooks/:id/test` sends one signed `webhook.test` event to that webhook, paused or not, and answers with the
result in the `lastDelivery` shape whether the endpoint accepted it or not. The result also becomes the webhook's latest
delivery. It is one attempt, never retried.

`events` on a change is checked as on create (V2-L20): `null` or `[]` is every event.

The TypeScript and Python SDKs gain `webhooks.update` and `webhooks.test`. For up to a day after the deploy, an account
whose data still runs older code answers both new routes with `503` (`webhook_update_unavailable`,
`webhook_test_unavailable`) and changes nothing. Retrying a past delivery by hand is not part of this.
