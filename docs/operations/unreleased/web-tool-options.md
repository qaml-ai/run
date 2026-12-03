### Facades: per-tool web options on web_search and web_fetch

Claude Managed Agents' `allowed_domains`, `blocked_domains`, `user_location` and `max_content_tokens` on the
`web_search` and `web_fetch` toolset entries, and OpenAI's `web_search.allowed_domains`, were refused with a 400. They
are now accepted, validated with each vendor's rules and enforced:

- A domain covers that host and its subdomains. `web_fetch` checks every URL and redirect hop before it is requested
  and fails with `url_not_allowed`; `web_search` leaves out results the lists exclude. Under Managed Agents' `limited`
  networking, a session whose `allowed_domains` entry is not within `allowed_hosts` is a 400, as at Anthropic, and a
  rostered agent's lists are bound by the session agent's. An OpenAI `allowed_domains` list also limits the pages the
  agent opens.
- `user_location` (Managed Agents) and `location` (OpenAI, stored but not applied before) are sent to the search
  provider as a country: exa, brave and parallel take it; city, region and time zone are not used by any provider, and
  Cloudflare Web Search (the default) takes none. Each search result names the fields that were not used.
- `max_content_tokens` caps each fetch at four characters a token.
- Native agents get the same through `webTools` on `PUT /v2/agents/:key` (`v2/docs/API_V2.md`).
- An agent's object still on code from before this change is refused with `503 web_tools_unconfirmed` rather than
  storing the config without its lists.

Imports keep the options (a web tool whose options do not validate is imported disabled).
