### Browser Use Cloud sessions

Agents and definitions can set `browser: { provider: "browser-use" }` to run the interactive browser tools on Browser Use Chromium. Set a tenant or scoped key with `PUT /v2/providers/browser-use` or `PUT /v2/key-scopes/:scope/providers/browser-use`. Sessions resume between runs and stop on close or timeout. See `docs/guides/browser.md`.

Config changes — Optional Worker secret `BROWSER_USE_API_KEY` and positive hourly rate var `BROWSER_USE_PRICE_PER_HOUR_USD`. Both are required for platform sessions. Tenant keys need neither.
