### Self-host shims: Workers AI models and browser sessions

The self-host stand-ins in `v2/self-host/` now cover every call camelRun makes to its two Cloudflare bindings, not just Web Search and Quick Actions:

- **`AiShim.run`.** Decisions on Cloudflare-hosted models (`cloudflare/clef`, `cloudflare/clef-2` (default), `cloudflare/clef-omni`, `cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0`) run on the Workers AI REST API with the exact model id: set `SELF_HOST_WORKERS_AI_ACCOUNT_ID` and the secret `SELF_HOST_WORKERS_AI_API_TOKEN`, or `SELF_HOST_WORKERS_AI_URL` for another server with the same API. Unset, they fail with `ai_run_not_configured`. Previously they failed with `decision_model_unavailable`.
- **Browser sessions.** `browser_open` and the other session tools work on Chromium: each session is a browser context on your Chrome (`BROWSER_CDP_URL`), held by the new `BrowserShimSessionDO` (bound as `BROWSER_SHIM_SESSIONS`). It keeps its tabs and cookies between runs, and a proxy keeps it out of every other context on that Chrome. Previously these tools failed with `browser_sessions_unsupported`. Live View and Kitesurf sessions remain Browser Run only (`browser_engine_unsupported`).
- **Isolated quick actions.** One-shot Chromium tools on the shim now run in a browser context of their own, so they no longer share cookies with other calls.
- **Plain Chrome.** `BROWSER_CDP_URL` accepts a plain Chrome's `http://host:9222/json/version` and finds the browser's current WebSocket URL on each connection.

The workerd config (`npm run build:self-host:workerd`) and the wrangler and celld configs bind the new Durable Object. `self-host/smoke.ts` gained an `ai-run` check, and with `--browser-session` a session check. See `docs/operations/self-host.md`.
