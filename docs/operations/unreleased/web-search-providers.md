# web_search searches the web

The `web_search` builtin now searches with Exa, then Brave, then Parallel on the platform's keys (`EXA_API_KEY`, `BRAVE_SEARCH_API_KEY`, `PARALLEL_API_KEY`), falling through to the next provider when one has no key or fails. It returns up to `limit` results (default 5, at most 10), each with a title, URL, a snippet or highlight, and the published date when the provider gives one. Before, it asked DuckDuckGo's instant-answer API and returned no results for most queries.

Each answered search is billed at its provider's price (Exa $0.007, Brave $0.005, Parallel $0.001), on runs on your own model key too. Run usage counts them in `webSearches` and `webSearchUsd`. When no provider is configured the tool fails with a message saying so instead of returning empty results. An OpenAI-compatible `web_search_call` whose search failed reads `failed`.
