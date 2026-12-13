Connect Context.dev from Models with OAuth or an API key for Markdown in web_fetch.
A saved key wins over OAuth. If Context.dev fails, web_fetch tries your Firecrawl key and then direct HTTP.
Agents with network or domain restrictions keep direct HTTP.

Config changes: optional CONTEXT_OAUTH_CLIENT_ID and CONTEXT_OAUTH_CLIENT_SECRET on the Worker running TenantDO. Register the HTTPS VOICE_PUBLIC_URL origin with path `/v2/providers/context/oauth/callback`.
