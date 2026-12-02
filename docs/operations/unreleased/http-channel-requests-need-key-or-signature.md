### HTTP channels take requests with the API key or a valid signature

An HTTP channel made through `/v2/channels` (it has an `adapter`) now takes `POST /v2/channels/:id/inbound` only with
the tenant's API key (`Authorization: Bearer`) or, for a channel made with a `secret`, a valid signature. A channel
without a secret answered a request with neither; it now answers `401 channel_auth_required`, before any delivery is
recorded or agent made. The SDK's `channels.http(id).send` and `.stream` send the API key, so they are unchanged.

Legacy rows (no `adapter`: the plain `http`, `slack-webhook` and `email-webhook` channels, and migrated
`/channels/webhook/:id` URLs) keep taking unsigned requests when they have no secret. The console's HTTP channel form
and setup panel say what a channel without a secret takes.
