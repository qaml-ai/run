# Browser sessions

An agent with the `browser` builtin can drive a real browser across many tool calls: open a session, read the page as
an accessibility snapshot with element refs, click, type, fill forms, navigate, wait, take screenshots it can see, and
close it. Logins survive between calls, and with a named profile between sessions. This is the v2 runtime (`/v2`);
the browser runs on Cloudflare Browser Run, Browser Use Cloud or your own browser over CDP.

On Cloudflare and your own CDP browser, the one-shot tools are still there for a single page load: `browser_markdown`, `browser_extract`, `browser_snapshot`
and `browser_screenshot` with a `url`.

## A session, step by step

```text
browser_open      { url: "https://app.example.com/login", engine: "chromium", profile: "app" }
browser_type      { ref: "e3", text: "ada@example.com" }
browser_type      { ref: "e4", text: "…", submit: true }
browser_wait      { text: "Dashboard" }
browser_click     { ref: "e17" }
browser_screenshot{ }                       → an image the model sees
browser_close     { }                       → profile "app" saved
```

Every action answers with one line of what happened, the session line (id, provider, engine, tab, URL, title), any
notes, and what changed on the page since the last snapshot (lines added `+` and removed `-`), or the new page's
snapshot when it navigated. The agent rarely needs a separate `browser_snapshot` call.

A snapshot is one element per line, indented by nesting, like Playwright MCP's:

```text
- heading "Sign up" [level=1]
- form
  - textbox "Name" [ref=e31]
  - combobox "Plan" [ref=e32]: "Free"
    - option "Free" [selected]
    - option "Pro"
  - checkbox "I agree" [ref=e33]
  - button "Submit" [ref=e35]
```

Interactive elements carry a ref. A ref names one element for as long as that document lives; after a navigation the
new page's refs are new numbers, so an old ref is never another element: it fails with `browser_stale_ref`, which says
to snapshot again. Long pages are paged (`offset`); same-origin frames and open shadow roots are included.

## Tools

| Tool | Inputs | Result |
| --- | --- | --- |
| `browser_open` | `url?`, `engine?` (`kitesurf` / `chromium`), `name?`, `viewport?` `{width,height}`, `deviceScaleFactor?`, `mobile?`, `userAgent?`, `colorScheme?`, `profile?`, `proxyCountryCode?` and `profileId?` (Browser Use), `ephemeral?` (default false), `idleTimeoutSeconds?` (30-1200, default 300) | session id and the page's snapshot |
| `browser_close` | `session?`, `saveProfile?` | closed, profile saved |
| `browser_sessions` | `deleteProfile?` | open and recent sessions (an open one's `idleClosesInSeconds` and `expiresAt`, its maximum lifetime of up to 4 hours), saved profiles, the limit |
| `browser_snapshot` | `session?`, `ref?` (a subtree), `offset?`, `maxChars?` | the accessibility snapshot |
| `browser_click` | `ref`, `doubleClick?`, `button?`, `modifiers?`, `force?` | result + page changes |
| `browser_type` | `ref`, `text`, `clear?`, `submit?`, `slowly?` | keyboard input, as a person types |
| `browser_fill` | `fields: [{ref, value}]` (string, or boolean for a checkbox) | sets values, fires input and change |
| `browser_select` | `ref`, `values` (option values or labels) | selected options |
| `browser_hover`, `browser_drag` | `ref`; `from`, `to` | mouse events |
| `browser_press` | `key` (`Enter`, `Tab`, `Escape`, `ArrowDown`, `Control+a`, a character), `ref?` | key events |
| `browser_scroll` | `direction?`, `amount?`, `ref?` (a scrollable element), `toRef?` | scroll position |
| `browser_upload` | `ref` (an `<input type=file>`), `paths` (workspace files, 10 MB in all) | attached files |
| `browser_navigate`, `browser_back`, `browser_forward`, `browser_reload` | `url`; `timeoutMs?` | the new page's snapshot |
| `browser_wait` | `text?`, `textGone?`, `selector?`, `url?` (substring or `*` glob), `networkIdle?`, `time?`, `timeoutMs?` (max 120 s) | waited, or `browser_wait_timeout` naming what did not happen |
| `browser_tabs` | `action` (`list` / `new` / `select` / `close`), `index?`, `url?` | tabs, numbered from 1 |
| `browser_dialog` | `accept`, `promptText?` | answers an alert, confirm or prompt |
| `browser_extract` | `session?`, `ref?`, `format?` (`text` / `markdown` / `html`), `offset?`, `maxChars?` | page or element content |
| `browser_screenshot` | `session?`, `ref?`, `fullPage?`, `format?`, `quality?`, `path?` | an image for the model (and a workspace file with `path`) |
| `browser_console` | `level?`, `all?`, `limit?` | console messages and uncaught errors, redacted |
| `browser_network` | `filter?`, `type?`, `failedOnly?`, `includeHeaders?`, `limit?` | recent requests, redacted |
| `browser_download` | `ref?` (a link) or `url?`, `path` | the file in the workspace (10 MB), fetched with the page's cookies |
| `browser_evaluate` | `expression?`, `function?`, `ref?` | JSON result; off unless allowed (below) |
| `browser_live_view` | `mode?` (`tab` / `full` / `devtools`), `expiresInSeconds?`, `instructions?` | a Live View link for a person (Chromium) |

`session` may be left out while exactly one session is open. `browser_snapshot`, `browser_screenshot` and
`browser_extract` with a `url` (and no `session`) are the one-shot Quick Actions on Cloudflare and your own CDP browser.

## The session model

- A session belongs to one agent and lives in that agent's Durable Object: its Browser Run session id, provider,
  engine, viewport and emulation, current tab, last snapshot and highest ref, and (for Kitesurf and your own browser)
  the state saved after every action: cookies, localStorage, the URL and the other tabs' URLs.
- The agent's Durable Object holds the browser's connection only while it is being used: the connection closes when a
  run ends and after 30 seconds without a browser call, and nothing pings it, so an open session does not keep the
  object awake between turns. The next browser call reconnects, and sets the viewport and emulation again.
- **Chromium** sessions are Browser Run sessions acquired with Browser Run's longest keep-alive (20 minutes; every
  command renews it); camelRun closes them at their own idle timeout, so Browser Run's close is only the backstop. A reconnect goes to the same Browser Run session by id and resumes it:
  tabs, cookies, form input and page state are where they were (the result says `resumed`).
- **Kitesurf** sessions exist only while connected: Browser Run's CDP endpoint is the only way in, with no keep-alive
  and no reconnecting by session id. So **a Kitesurf session is rebuilt between turns** (and after 30 seconds without a
  browser call): a new browser opens at the last URL with the saved cookies, localStorage, viewport and tabs, and the
  result says `rebuilt` and that every earlier ref is stale. Anything that was only in the page (unsaved form input,
  JavaScript memory, a scroll position) does not survive. An agent that needs it should open the session with
  `engine: "chromium"`.
- **Your own CDP browser** (`browser: { provider: "cdp" }`): as Kitesurf, unless the reconnect finds the session's tab
  again.
- Sessions outlive the run that opened them: in a chat, where each user message is its own run, the browser is still
  there on the next turn. They close on `browser_close`, after `idleTimeoutSeconds` unused (default 300, from 30 to
  1200; the agent's `browser.idleTimeoutSeconds` sets its default; the alarm reaps them), 4 hours after they opened
  however busy (`SESSION_LIMITS.maxLifetimeMs`), and when the agent is deleted. `ephemeral: true` opts a session into
  also closing when the run that opened it ends. On Browser Run, `browser_live_view` raises the session's idle timeout to the link's
  lifetime, up to 20 minutes, so it stays open while a person works in it.
- A session past its 4 hours is closed by the alarm or, at the latest, by the next call on it, which fails with
  `410 browser_session_expired` (as does every later one): it is never reopened behind the agent's back. Open a new one
  (with the same `profile` to keep a login).
- An agent may have `browser.maxSessions` open at once (default 3, at most 10); one more is `429
  browser_session_limit`, naming the open ones.
- An account may have 20 Browser Run Chromium sessions open at once across all its agents (an operator can change it per account:
  `browserSessionLimit` on `PATCH /v2/admin/ops/account`). One more is `429 browser_session_limit`, naming the
  account's limit. Kitesurf, Browser Use and your own CDP browser are excluded. The count is kept in the account's
  TenantDO and freed when a session closes, however it closes.

## Browser Use Cloud

Use `browser-use` to run a session on Browser Use's stealth Chromium with a residential proxy and CAPTCHA solving.
Store your Browser Use key once with `PUT /v2/providers/browser-use` and body `{ "apiKey": "…" }`. A key scope
uses `PUT /v2/key-scopes/:scope/providers/browser-use` and needs its own key. Keys are sealed and never returned.
Set the following on the agent or definition. Leave `engine` out.

```json
{
  "builtins": ["browser"],
  "browser": {
    "provider": "browser-use",
    "proxyCountryCode": "us",
    "solveCaptchas": true,
    "enableRecording": false,
    "timeoutMinutes": 15
  }
}
```

For example, to inspect a public Zillow listing page where you have permission, use the interactive tools.
A site can still deny access. If it does, stop and close the browser.

```text
browser_open       { name: "homes", url: "https://www.zillow.com/seattle-wa/", ephemeral: true }
browser_snapshot   { session: "homes" }
browser_extract    { session: "homes", format: "markdown" }
browser_close      { session: "homes" }
```

- `proxyCountryCode` is a lowercase two-letter country code (default `"us"`). Pass `null` to disable the proxy.
  `solveCaptchas` defaults to true and `enableRecording` to false. Recordings can contain sensitive page content.
- `profileId` selects an existing Browser Use profile, including its storage and browser fingerprint. It requires a
  tenant key because the platform account is shared. The agent's own `profile` still saves cookies and localStorage
  independently. `browser_open` can override `proxyCountryCode` and `profileId` for one session.
- `viewport` sets the screen at creation (width 320–6144, height 320–3456). Resizing stays off. Browser Use fixes
  the user agent, scale, mobile mode and color scheme. Requests for overrides get a note.
- The same browser resumes across turns. `browser_live_view { session: "homes" }` returns the provider's live link.
  Treat it as a credential. Browser Run modes, link lifetime and handoffs do not apply. The idle timeout still applies.
- `timeoutMinutes` is the provider lifetime (integer 1–240, default 60). The first of this deadline, idle timeout,
  run end for ephemeral sessions, explicit close, agent deletion or the four-hour limit closes the browser.
  Disconnecting CDP leaves it running. camelRun sends a stop request and retries an interrupted or failed stop
  from the agent's alarm until it succeeds or the timeout ends the session.
- Use `browser_open` for the URL, then session tools without a URL. One-shot calls such as `browser_markdown`
  return `browser_engine_unsupported`. No other browser provider takes over.

## Engines

On Cloudflare Browser Run, Kitesurf is the default engine; `engine: "chromium"` (or the agent's `browser.engine`) picks Chromium. The engine is
fixed when the session opens and every result reports it. A session never changes engine on its own: anything Kitesurf
cannot do fails with `browser_engine_unsupported`, naming the action and suggesting `engine: "chromium"`.

Measured against production Browser Run on 2026-12-01 (the smoke test, `v2/scripts/browser-session-smoke.ts`):

| | Kitesurf | Chromium |
| --- | --- | --- |
| open, navigate, snapshot, click, type, fill, select, press, hover, scroll, wait, back/forward | yes | yes |
| tabs, console, network, extract, screenshots (page and element), evaluate | yes | yes |
| upload | text files only (binary: `browser_engine_unsupported`) | yes |
| dialogs (alert, confirm, prompt) | no (the page's `alert()` is not implemented) | yes |
| Live View and handoff | no (`browser_engine_unsupported`) | yes |
| state between turns (connection closed) | rebuilt from cookies, localStorage, URL and tabs; in-page state lost | resumed, in-page state kept |
| price | $0 (beta), while connected | $0.12 per browser-hour, open to close |

Interactive Kitesurf sessions need the deployment's `BROWSER_RUN_ACCOUNT_ID` and the secret `BROWSER_RUN_API_TOKEN`
(an account API token with only the Browser Run Write permission); `npm run check:config` lists both. Without them `browser_open` on Kitesurf is
`browser_engine_unsupported`, naming what is missing and telling the agent to use Chromium. Chromium sessions use the Worker's `BROWSER` binding.

## Logins

- **Profiles.** `browser_open { profile: "app" }` loads the agent's saved cookies and localStorage for `app` (sealed in
  the agent's Durable Object) and saves them again when the session closes. A profile is the agent's own; another
  agent cannot read it. `browser_sessions { deleteProfile: "app" }` deletes one.
- **Credential records.** For a private app, store its cookies or headers once as a sealed provider record and name it
  on the agent:

  ```http
  PUT /v2/providers/browser-credential-staging
  { "baseUrl": "https://staging.example.com", "headers": { "X-Preview-Token": "…" }, "apiKey": "session=…; csrftoken=…" }
  ```

  ```json
  { "browser": { "provider": "cloudflare", "engine": "chromium", "credentials": ["staging"] } }
  ```

  `baseUrl` is the exact origin; `apiKey` holds cookies as a `Cookie` header value. Headers are added only to
  requests whose origin is exactly that one and taken off every other request, so a redirect that leaves the origin
  loses them; cookies are set as host-only, httpOnly cookies for that host. A missing record is
  `browser_credential_not_found`, never a session without it. Key scopes have their own records
  (`/v2/key-scopes/:scope/providers/browser-credential-…`).
- **Per-run tokens.** A run request can carry short-lived tokens:
  `POST /v2/agents/:id/runs { prompt, browserCredentials: [{ origin, headers?, cookies? }] }`. They are sealed for the
  run, applied like a record to their exact origin, removed from every session (cookies included) when the run ends,
  and never logged or returned.

The model never sees credential values: they are not in snapshots, console or network output, or profiles, and the
cookies are httpOnly.

## Screenshots and codemode

A screenshot is an image block in the tool result, so the model sees it. Inside a codemode script, a tool's images do
not reach the script; camelRun attaches them to the codemode result instead, after its text, each labelled with the
tool that returned it (an image the script already showed with `image()` is not attached twice).

Codemode scripts have a 15-minute active execution limit (excluding parked wait time). An optional first line
sets a lower active-time cap up to 15 minutes:

```js
// @options: {"timeout_ms": 300000}
await tools.browser_open({ url: "https://app.example.com" });
// … a long test …
```

`timeout_ms` may be at most 15 minutes (a larger value is refused with `codemode_timeout_too_long`). For longer work,
call the browser tools directly, or split the script: the session lives across calls, so a test can continue in the
next script where the last one stopped.

## A person in the loop

On Cloudflare, `browser_live_view` (Chromium) returns a Browser Run Live View link, valid to connect for up to an hour, that lets a
person watch (and in `tab` mode control) the browser, for a CAPTCHA, a 2FA code or a step the agent should not do.
With `instructions` it also starts a Browser Run handoff, which the person marks Done or Failed in the Live View. The
agent gives the link to the person with `ask_human` ("open this link, log in, then reply done") and snapshots when
they answer. The link is a credential: anyone who has it can use the browser until it expires.

## Security

- On Browser Run and Browser Use, navigations and the page's own document, XHR, fetch and EventSource requests to private,
  loopback, link-local or metadata addresses are refused (`browser_url_blocked`, the same rules as web_fetch), also
  after a redirect. Only http(s), `data:` pages and `about:blank` open. Your own CDP browser follows its own network.
- Console and network output is redacted: credential values, secret-named headers (`Authorization`, `Cookie`, …),
  credential-looking query values and common token shapes become `***`.
- `browser_evaluate` is off on Cloudflare Browser Run and Browser Use unless the agent sets `browser.evaluate: true`, and on by default
  for your own CDP browser (`browser.evaluate: false` turns it off).
- Caps: snapshots 60,000 characters a page (12,000 by default), extracts 100,000, screenshots 15 MB, uploads and
  downloads 10 MB, profiles 512 KB.

## Billing

An open browser is billed until it closes; it closes after 5 idle minutes (configurable up to 20) or 4 hours.

Prices are the one-shot tools': Chromium $0.12 per browser-hour, metered to the millisecond with no minimum; Kitesurf
$0 while Cloudflare has not priced it; your own browser $0 (you pay your vendor). A session is billed at the price when
it opened (the rate is kept on the session), so a price change never reprices a session that is already open.

- **Chromium**: the time it was open, idle time included, from asking Browser Run for the browser to telling it to
  close, so close sessions you are done with.
- **Kitesurf**: only while connected. Its browser is torn down after 30 s without a browser call and between turns,
  then rebuilt; each connection is a span from connect to teardown, and the session is billed on their sum, not on the
  wall time it was open.
- **Browser Use** records wall time at $0 with your key. Browser Use charges you directly, with unused
  browser time refunded on stop, rounded to minutes with a one-minute minimum. Without a tenant key an unscoped
  agent can use the deployment's key only when the operator also sets a positive hourly rate. camelRun meters
  wall time at that rate. The usage event includes `providerSessionId`, `proxyCountryCode` and, when returned
  on stop, `proxyUsedMb` and `browserCost`. Vendor figures are informational.
- **Your own CDP browser**: recorded at the wall time it was open, at $0.

A session's `usage.tool_recorded` event (and its settlement note) says how it closed (`closedBy`: `close`, `idle`,
`run_end`, `agent_delete` or `max_lifetime`) and `idleMs`, its open time with no browser call in flight. The charge
settles when the session closes: a `browser_close` the
agent calls joins that run's usage (`browserCalls`, `browserMs`, `browserUsd`); a close outside a run (the idle
reaper, an ephemeral session at run end, agent delete) is the agent's own settlement on the account, never added to
another run that happens to be active. A Chromium session is billed at its close, on camelRun's measured time, so a
`browser_close` is on that run's usage and receipt at once. Browser Run reports its own start and end for the session
only minutes later: camelRun compares the two then (logged as `browser_session_reconciled`, or
`browser_session_unreconciled` when Browser Run never reports the end) and charges nothing more.

A Chromium close is recorded as owed (release the browser, release the account's slot, bill the time) in the same
write that marks the session closed. If the agent's Durable Object restarts before that finishes, its next alarm
finishes it: the slot is freed, the browser is told to close, and the session is billed once, up to that moment but
never more than 20 minutes (Browser Run's keep-alive) past the close, and never more than 4 hours in all. Such a
session can be billed up to that alarm's delay (about 30 seconds) more than its browser ran.

A session name can be used again as soon as its session is closed. The closed session stays in `browser_sessions` for
24 hours under its own id (`<name>~<8 hex>`), with its own bill; the name opens a new session. If the earlier close is
still finishing, `browser_open` answers `409 browser_session_closing`: try again. The one limit: when the same run
closes a name and opens it again, both sessions are billed, but their `usage.tool_recorded` events share the envelope
`id` (`evt_usage_browser_session%3A<name>_0_<runId>`), so a receiver that counts each `id` once sees the first only.

## Deploying into your own Cloudflare account

New settings and what they are for:

| Name | Kind | Required | How to set it |
| --- | --- | --- | --- |
| `BROWSER` | binding (Browser Run) | Required for Cloudflare Browser Run | Already in every camelRun Worker config: `"browser": { "binding": "BROWSER" }`. Chromium sessions use its `acquire`, `connectSession`, `closeSession`, `getSession` and `history` methods; nothing new to configure. |
| `BROWSER_RUN_ACCOUNT_ID` | var (or secret) | Required for Kitesurf sessions; optional otherwise | The Cloudflare account id the Worker deploys to (the config's `account_id`). Add `"BROWSER_RUN_ACCOUNT_ID": "<account id>"` to the Worker config's `vars`, or `npx wrangler secret put BROWSER_RUN_ACCOUNT_ID -c worker/wrangler.production.jsonc`. `check:config` fails when it differs from `account_id`. |
| `BROWSER_RUN_API_TOKEN` | secret | Required for Kitesurf sessions; optional otherwise | An account API token with only the **Browser Run Write** permission (below). `npx wrangler secret put BROWSER_RUN_API_TOKEN -c worker/wrangler.production.jsonc`. Never in `vars`: `check:config` fails if it is. |
| `BROWSER_DEFAULT_ENGINE` | var (existing) | Optional | `kitesurf` (default) or `chromium`: the engine a session or one-shot call gets when neither the call nor the agent picks one. Leaving it `kitesurf` without the two Kitesurf settings makes `browser_open` fail with `browser_engine_unsupported` unless the call asks for Chromium. |
| `BROWSER_USE_API_KEY` | secret | Optional | Platform Browser Use Cloud key. Set as a Worker secret only. Tenant keys take precedence. |
| `BROWSER_USE_PRICE_PER_HOUR_USD` | var | Required with the platform key | Positive USD per browser-hour. Without both settings, supply your own key. |
| `BROWSER_RUN_API_BASE` | var | Tests only | Ignored in production (`CAMELFS_BACKEND=cloudflare` or `STRIPE_MODE=live`). Do not set. |
| `BROWSER_ALLOW_LOOPBACK` | var | Tests only | `1` lets tests use `http://127.0.0.1` pages and credential origins; ignored in production. Do not set. |

Creating `BROWSER_RUN_API_TOKEN`: in the Cloudflare dashboard, go to **Manage Account > Account API Tokens** (an
account-owned token, not one tied to a person) and choose **Create Token > Create Custom Token**. Give it one
permission, **Account > Browser Run > Write** (shown as "Browser Rendering - Edit" in older dashboards), limited to the
account the Worker deploys to, with no other permissions or zones, and create it. Copy the value straight into
`wrangler secret put`; it is shown once. Check it with
`curl -H "Authorization: Bearer $TOKEN" https://api.cloudflare.com/client/v4/accounts/<account id>/browser-run/devtools/session`
(a JSON list, possibly empty). Rotate it by creating a new token, putting it, then deleting the old one.

What each engine needs:

- **Chromium sessions**: the `BROWSER` binding only. Billed at $0.12 per browser-hour.
- **Kitesurf sessions**: `BROWSER_RUN_ACCOUNT_ID` and `BROWSER_RUN_API_TOKEN` (Kitesurf sessions exist only on Browser
  Run's CDP endpoint, which takes an API token; the binding has none). Free in beta. Without the two settings,
  `browser_open` on Kitesurf fails with `browser_engine_unsupported`, naming what is missing, and the Worker logs
  `browser_kitesurf_sessions_not_configured`. One-shot Kitesurf calls (`browser_markdown` and the `url` forms) need only
  the binding.
- **The account's own CDP browser** (`browser: { provider: "cdp" }`): no deployment settings; a tenant `cdp` provider
  record.
- **Self-host (`v2/self-host/`)**: the `BrowserShim` runs Chromium sessions as browser contexts on the operator's
  Chrome (`BROWSER_CDP_URL`), kept by its `BrowserShimSessionDO`. There's no Live View there, and Kitesurf sessions
  need Browser Run (`browser_engine_unsupported`), so open sessions with `engine: "chromium"`. See
  `docs/operations/self-host.md`.

## Errors

For Browser Use, `browser_provider_not_configured` means a missing or rejected key, `browser_provider_billing`
means credits or the key's spend limit ran out, and `browser_provider_forbidden` means the provider denied the request.
A missing profile or invalid options give `invalid_request`. Provider concurrency limits give `browser_session_limit`.
Open a new session if the provider reports the old one stopped (`browser_session_lost`) or it expired
(`browser_session_expired`).

`browser_session_required`, `browser_session_not_found`, `browser_session_closed`, `browser_session_exists`,
`browser_session_closing`, `browser_session_limit`, `browser_session_lost` (the next call reconnects), `browser_stale_ref`,
`browser_element_obscured` (pass `force`), `browser_element_disabled`, `browser_element_not_visible`,
`browser_element_not_editable`, `browser_option_not_found`, `browser_wait_timeout`, `browser_no_dialog`,
`browser_url_blocked`, `browser_engine_unsupported`, `browser_evaluate_disabled`, `browser_credential_not_found`,
`browser_download_failed`, `browser_timeout`.
