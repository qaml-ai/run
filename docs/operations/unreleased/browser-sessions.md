### Interactive browser sessions

Agents with the `browser` builtin can now drive a real browser across many tool calls, the way Playwright MCP,
browser-use or Stagehand do. See `docs/guides/browser.md`.

- **Sessions.** `browser_open` (engine, viewport and emulation, optional start URL, optional named profile),
  `browser_close`, `browser_sessions`. A session's state lives in the agent's Durable Object, which holds no browser connection
  between turns (it closes at run end and after 30 s without a browser call, unpinged). Chromium reconnects to the same
  Browser Run session by id and resumes, in-page state included (kept alive up to its 20-minute keep-alive). Kitesurf
  sessions exist only while connected, so they are rebuilt between turns from saved cookies, localStorage, URL and
  tabs, and the result says so: unsaved form input and JavaScript state do not survive; use `engine: "chromium"` for
  that. Viewport and emulation are
  set again on every reconnect. Sessions persist across runs (each chat message is its own run) and close on
  `browser_close`, after `idleTimeoutSeconds` idle (default 600, reaped by the alarm), and when the agent is deleted;
  `ephemeral: true` also closes one when its run ends. `browser.maxSessions` caps open
  sessions (default 3).
- **Actions by element ref.** `browser_snapshot` is an accessibility snapshot with refs (`e12`), paginated;
  `browser_click`, `browser_type`, `browser_fill`, `browser_select`, `browser_hover`, `browser_press`,
  `browser_scroll`, `browser_drag`, `browser_upload` (workspace files), `browser_navigate`, `browser_back`,
  `browser_forward`, `browser_reload`, `browser_wait` (text, selector, URL, network idle), `browser_tabs`,
  `browser_dialog`, `browser_extract`, `browser_screenshot` (an image the model sees), `browser_console` and
  `browser_network` (redacted), `browser_download` (into the workspace) and `browser_evaluate` (off on Browser Run
  unless `browser.evaluate: true`). Each action returns a short result and what changed on the page. A ref from a page
  that changed is `browser_stale_ref`, never another element. With a `url`, `browser_snapshot`, `browser_screenshot`
  and `browser_extract` stay the one-shot tools they were.
- **Engines.** Kitesurf (default) and Chromium on Browser Run, and the account's own `cdp` browser. Anything Kitesurf
  cannot do (Live View, binary uploads, dialogs) is `browser_engine_unsupported` with a hint to use Chromium; a
  session never changes engine. Interactive Kitesurf sessions need `BROWSER_RUN_ACCOUNT_ID` and the secret
  `BROWSER_RUN_API_TOKEN` on the deployment (`check:config` lists them).
- **Logins.** Named profiles keep cookies and localStorage (sealed, per agent) between sessions. Per-origin credentials
  are sealed provider records, `PUT /v2/providers/browser-credential-<name>` with the exact origin as `baseUrl`, named
  in `browser.credentials`; a run request can carry short-lived `browserCredentials` for that run. Both apply only to
  their exact origin (headers leave a redirect off it), and the model never sees them.
- **Images in codemode.** Images returned by tools a codemode script calls are attached to the codemode result. A
  script's `// @options: {"timeout_ms": …}` may raise its 30 s limit up to 15 minutes.
- **Live View.** `browser_live_view` (Chromium) returns a short-lived link, optionally with a handoff, for a person to
  finish a step (CAPTCHA, 2FA); the agent shares it with `ask_human`.
- **Billing.** A session is billed when it closes on the start and end times Browser Run records (wall time while open,
  idle included): Chromium $0.09 per browser-hour, Kitesurf $0, the account's own browser $0. A `browser_close` joins
  its run's usage; a close outside a run (idle timeout, agent delete) is the agent's own settlement.
- **Security.** On Browser Run, navigations and the page's document, XHR and fetch requests to private, link-local and
  metadata addresses are refused, also after redirects.
