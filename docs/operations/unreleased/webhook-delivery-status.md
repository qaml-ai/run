### Webhooks say whether their deliveries work

`GET /v2/webhooks` now reports each endpoint's latest delivery attempt (V2-L12): `lastDelivery` (when, which event,
whether it worked, the HTTP status, an error code, the attempt number and how long it took), `lastSuccessAt` and
`consecutiveFailures`. Error codes are fixed: `http_<status>`, `timeout`, `redirect`, `invalid_webhook_url` and
`network`; no response body is kept. A 4xx that is not retried used to be dropped without a trace; it now shows as a
failed delivery. Only the latest attempt is kept: every failure, and a working webhook's success at most once a
minute. Recording never changes how events are delivered or retried.

In the console, Integrations › Webhooks gains Status and Last delivery columns. A working webhook reads quietly
("Ready", "Delivered · 4m ago"); a failing one shows a Failed badge, the problem in words ("Server error (503) · 2h
ago"), how many attempts in a row failed and when it last worked, and it moves to the top of the list. Webhooks now
use Channels' words and look: Add webhook (not New webhook), a Status column, Off in muted words instead of a Paused
badge, and Added instead of Created.
