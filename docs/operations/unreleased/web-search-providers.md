### web_search searches the web

The `web_search` builtin searches one named provider and returns up to `limit` results (default 5, at most 10), each with a title, URL, a snippet or highlight, and the published date when the provider gives one. Before, it asked DuckDuckGo's instant-answer API and returned no results for most queries.

- **Default: Cloudflare Web Search with Ceramic** (`cloudflare-ceramic`, $0.00025 a search). The other providers are `cloudflare-exa` ($0.007), `cloudflare-linkup` ($0.005), and the direct APIs `exa` ($0.007), `brave` ($0.005) and `parallel` ($0.001). An agent or definition picks one with `search: { provider }`; a deployment sets its default with `WEB_SEARCH_DEFAULT_PROVIDER`.
- **No automatic chain.** A search goes to its provider only. `search: { provider, fallback: [...] }` opts into trying others, in order, after it fails; the result then names the provider that answered and lists what failed first (`fallbackFrom`).
- **Clear failures.** With nothing left to try the tool fails with a coded message naming the provider: `search_provider_failed` (its error, scrubbed of the query and secrets), `search_provider_not_configured`, or `search_not_configured`. It never returns empty results instead.
- **Your own search key.** `PUT /v2/providers/exa` (or `brave`, `parallel`; or a key scope's) makes that provider search on your key, for $0 from camelRun. A record never borrows the platform's key, and a key scope without its own record fails with `search_provider_key_missing`.
- Each answered search is billed at its provider's price, on runs on your own model key too. Run usage counts them in `webSearches` and `webSearchUsd`. An OpenAI-compatible `web_search_call` whose search failed reads `failed`.
