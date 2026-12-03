### OpenAI Agents facade: `network.blocked_domains`

An `openai_hosted` environment's `network.blocked_domains` is enforced now instead of a 400. As at OpenAI, a nonempty
list needs `access: restricted`, cannot be combined with a nonempty `allowed_domains`, and takes no wildcard; at most
100 entries. Each is an exact host name (case and a trailing dot ignored): `example.com` does not block
`www.example.com`.

The session agent gets the new camelRun denylist policy, `network: { blockedHosts: [...] }`, also on native `/v2`
agents. The sandbox's internet stays off and its HTTP and HTTPS go through the egress gateway, which forwards every host
but the blocked ones (403 naming the host for those). No other protocol, port or raw IP leaves the sandbox, as under an
allowlist. `web_fetch` refuses a blocked host on every redirect hop (`url_not_allowed`), and `web_search` leaves out
results on one. Python and npm packages install under a denylist.

Rollout: a denylist needs sandbox policy version 8 (`v2/worker/src/lib/sandbox-policy.ts`). An agent object, lineage
or container still on older code refuses it or fails to confirm it (`503 sandbox_policy_unconfirmed`), and code that
knows only allowlists reads it as "no allowed host": closed, never open. Imports of OpenAI sessions with
`blocked_domains` keep the list instead of importing `access: disabled`.
