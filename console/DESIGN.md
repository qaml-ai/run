# Console design

The console wears camelStream's design system, which camelRun inherited when Stream retired: a quiet, square,
monochrome tool, with the dithered brand only at the edges of a first session. It is two things at once: a clean front
end over the camelRun API, and a first run that gets a developer from sign-up to "my code called an agent" in a few
minutes.

Every component below, in every state, is at `/console/__gallery` (`web/pages/dev-gallery.tsx`). Look there before
building something; add to it when you build something shared.

## Tokens

`web/style.css` holds the palette: two five-step ramps, paper (light) and ink (dark), and two accents.

- Signal blue `#5aa7ff`: live, and nothing else (the Running badge, "Working…", "Waiting for a run", `--chart-1`).
- Alert red `#ff4d3d`: errors and destructive actions (`--destructive`). A destructive button rests on a darker mix of
  it so white words read: 85% with black, `#ce3c2f`, 4.87:1; hover 73%, `#a82f25`, 6.8:1. The token is the same in
  both themes, so are the ratios.
- Never an accent on ordinary buttons or links, and no Tailwind palette colors. Surfaces are tokens, without alpha
  washes. Placeholders are `--placeholder`, one step lighter than muted text, so they never read as typed.
- `--border-strong` is a hovered border. `--ring` is ink: the focus ring is 2px with a 2px gap
  (`ring-2 ring-ring ring-offset-2 ring-offset-background`), inset only where a gap would be clipped (flush rows,
  scrolling tab rows). Fields you type in (inputs, text areas, select and combobox triggers, the chat composer) show
  focus as a 2px ink edge instead (an ink border and a 1px ring), with no gap, since they keep focus while you type.

`--radius` is 0: everything is square. `rounded-sm/md/lg` follow the token; bare `rounded`, `rounded-xl` and
`rounded-full` do not, so they are not used.

## Type

| Face | Role |
| --- | --- |
| Figtree | everything by default: headings, body, navigation, dialogs, labels, a row's name |
| Geist Mono | code, IDs, keys, model ids (even as a row's name), prices, usage figures |
| Silkscreen | pixel labels: eyebrows, badges, table heads, brand buttons, error codes, through `PIXEL_STYLE`, never a utility; never for data or anything you need to read closely |
| CamelCool | display, for the three moments below only |

Sizes: page titles 24/32 (20 on phones), section titles 16/24 semibold, panel and dialog titles 15/22, body 14/20,
meta 13/18 muted, captions 12/16. Controls and card text never go below 13px; inputs are 16px on phones so iOS
doesn't zoom. CamelCool is written in sentence case and draws capitals; its apostrophes come from Silkscreen through a
`unicode-range` face. Fonts are self-hosted (the CSP allows fonts from `'self'` only).

## The three moments

1. Sign-in (`components/auth-layout.tsx`): `DitherLiquid` current behind an eyebrow and headline.
2. Get started (`SetupBand`): a band of `DitherLiquid` swell beside the eyebrow, the one-line headline and one
   sentence; never behind body text. "Your agent is live" uses it once, when the steps finish in this browser session.
3. The first API key (API keys, with none): `FirstRunPanel` over `DitherAurora` curtain.

Not-found and error pages use `StatusPanel`: the bare curtain, the code in Silkscreen, the words in Figtree on a solid
panel. Every other surface is a working surface: no art, no display type. `web/components/dither/` is consumed, not
edited; motifs pause offscreen and paint a still frame under reduced motion.

## Structure

- **Sidebar** (`web/lib/nav.ts`, `components/app-sidebar.tsx`): what you watch (Overview, Agents, Usage, Experiments), a rule, then
  the building blocks (API keys, Models, Definitions, Repositories, Integrations). At the foot: Docs, Settings, the Credit row, the
  account menu. The Credit row (and the phone top bar's credit chip) is one link to Billing in every state, with the
  red pixel when credit is low or gone; it never holds an Add credit button. While setup is open, Get started's
  progress card sits above the nav ("1/3 · Next: Create an API key"). The desktop sidebar starts at 1024px; below that,
  a 56px top bar and the nav in a left sheet.
- **Coding-tool card** (`components/mcp-nudge.tsx`): once Get started is closed, a card floats over the page's
  bottom-right corner, 24px above the window's foot, its right edge on the page column's at every width (a fixed frame
  in `main.tsx` repeats the sidebar, the gutters and the `max-w-6xl` column, the preview's narrower ones included, and
  lets clicks through around the card). It shows on every page from 1024px wide (not on phones: the steps happen in a
  terminal) but the preview's Home, which offers the same beside its tabs. Covering the page is the point: closing it
  is what gets it read, so it isn't tucked anywhere quiet. "Ask Claude Code" (the name rolls) over a typed ask about the
  account's own agents, and "Add camelRun to your tool", which opens the steps to connect over MCP
  (`components/mcp-connect.tsx`). 288px wide, at `z-40`, so dialogs, sheets, menus and tooltips cover it. It must read
  as on top of the panels it covers: in light, popover's ground (the panels' own) with a deep two-layer ink shadow; in
  dark, where shadows hardly show, `--muted`, a step lighter than the panels, with `border-strong` at 60%. It comes in
  2.5s after the page, rising 8px as it fades (still under reduced motion), and never takes focus. While it shows, the
  page keeps room at its foot (the card and 48px), so scrolled to the bottom nothing is left under it, and a bar stuck
  to the window's foot rises above it by that room (`bottom-[var(--nudge-room,0px)]`; an agent's Save bar does below
  1280px, where it runs under the card). It stays, visit after visit, until × (a name, no tooltip) or until a step was
  copied and the dialog closed: per person, in this browser, in step across tabs. The account menu's "Add to your
  coding tool" opens the same steps any time.
- **Settings** opens on Billing (`/settings/billing`, then Team and Account). The sidebar swaps to its pages
  with "Back to console".
- **Teams** show only when `/v2/me` has `team` (servers turn them on). They stay quiet for a team of one: Team is a
  Settings page; the team's name sits under yours in the account menu when it has a name of its own (not just
  yours, as older teams are named), and the menu lists your teams to switch only when you're on more than one, each
  with an ink-filled mark so a team never reads as a person. A team named after its founder reads "Ana Ruiz's team"
  everywhere (Team page, invite dialog, invite page, email) and counts as not named yet.
  Admins get Invite people in the account menu (`settings/team?invite=1`); invites are listed for admins only, each
  row with at most one inline action (Resend when expired, Copy link when the email failed or wasn't sent). An
  invite link (`/console/invite/:token`) is a sign-in moment, in the sign-in layout, signed in or not; joining lands
  on home with a "You joined …" notice (`?joined=<teamId>`). Members see Billing but don't change it: one "Admins
  manage billing" note, no Add credit, no card or change buttons, and notices ask them to ask an admin instead.
- **Home** (`/console/`) is Get started until its three steps are done or skipped (a per-account flag in localStorage;
  `web/lib/onboarding.ts`), then Overview. `/start` always opens Get started; `?start=code` opens step 3.
- **Overview** opens on its four figures, straight under the header: Spend · 30 days, Model calls today, Running now,
  Failed · 24h. Then Daily spend beside Top models (halves at 1024, 2:1 from 1280), then the Agents panel (running
  first, then by last run). Failures are said once, in Failed · 24h: the number of agents, red above 0, and "Show
  them" to Agents › Failed · 24h. No panel repeats them and the Agents panel doesn't lift them out of last-run order;
  a failed row's Last run reads "Model error · 2m ago". Model ids on Overview drop their provider
  ("claude-sonnet-4-5"). With nothing run in 60 days and no failure, one empty state stands in for the figures and
  charts.
- **URLs:** an agent's tabs (`/agents/:id/runs|evals|files|schedules|settings`, none is Chat), a repository's
  (`/repos/:id/files|history`) and Integrations' (`/integrations/channels|webhooks|credentials`) are link tabs with their own URLs.
  Suggested evals opens from Agents at `evals` or from a definition at `evals?definitionSlug=`. Use `view=improve` on any Evals page to review and test proposed changes.
  A run opens as `?run=`, a definition as `definitions?edit=`, a channel as `integrations/channels?channel=<id>`,
  New agent as `agents?new=1`, Add credit as `settings/billing?add=credit`. Every old URL keeps working through
  `redirectFor`; unknown paths are a 404.
- **One container.** Every page sits in the same `max-w-6xl` column, so titles share one left edge. Settings
  (`max-w-4xl`) and Get started (`max-w-3xl`) are narrower inside it, on the same edge. Gutters are 16px on phones,
  24px from 640px, 40px from 1024px. Pages don't add their own outer width. The one exception is an agent's Chat:
  under the header and tabs (which keep the left edge), the transcript and composer share a centred 768px reading
  column.
- **Notices** (out of credit, a moved v1 account) sit at the top of the page column, as `Alert`s, the same way on every
  page. Out of credit, Add credit is said once per view: in that notice, in Billing's Credit panel (Billing hides the
  notice), or in the Get started step it stops (step 1 beside a disabled composer, step 3 above "Waiting for a run";
  Get started hides the notice while step 1 is to do); never in the Credit row. Low credit only marks the Credit row
  ("· low") and Billing ("Running low"). Credit is low under $2 (starter credit, under 20¢), or when it lasts less
  than a week at the recent spend: the average a day over the last seven full UTC days of the spend that credit pays
  for (starter credit pays for its one model first), from `/v2/billing`'s `usage`, once spending began three days
  back. Billing says how long it lasts ("Lasts about 5 weeks at your recent spend"), and "Too early to tell how long it
  lasts" before that.
- **Unsaved edits** register `useNavigationGuard` (`web/lib/router.tsx`): leaving asks through `NavigationPrompt`
  ("Discard unsaved changes?" · Keep editing · Discard), Back and Forward included, and closing the tab asks through
  the browser. An agent's own tabs keep its draft and never ask. A sheet with unsaved edits asks the same way
  (`useSheetGuard`, `web/components/sheet-guard.tsx`) on every way out but a save: Escape, a click outside, its close
  button, Cancel, Done, leaving the page. While a save is on its way it stays open and Back waits. Anything typed or
  picked is an edit, a pasted token included (a step inside a sheet, like Slack's keys, reports its own with
  `useSheetEdits`); picking a kind alone is not, and a field changed back isn't either.
- A dialog opened over a sheet or another dialog brings its own backdrop, so what's under it dims and takes no clicks.
- Lists that can grow are paged on the server or in the page; only the page in view is polled, and list pages never
  make a request per row.
- **Agents** come from one shared list (`web/lib/agent-index.ts`) that the sidebar, Overview, Agents, Definitions and
  Repositories all read, so nothing polls twice. Past the 200 the API lists at once, it walks the pages, up to the
  2,000 most recently active. No list stops silently: one that holds only part of an account says so with both counts,
  and Agents' search then asks the server, which finds any agent by the start of its name.

## The new console

The new console is the default for everyone. Open any console URL with `?preview=off` to see the old one in this
browser, and `?preview=on` to come back; either opens Home. The old console has no menu item: the address is the
only way. The choice belongs to the signed-in person and account, and other tabs pick it
up on their next load. Until an explicit "off" is read, the new console shows, so nothing needs to be set.
From 1024px through 1369px the new console uses a 220px sidebar and 32px gutters. Home keeps its range, agent and day
across Overview, Usage, Spend, Issues and Outcomes. The logo and Home link remember the range and agent for this team
in this browser tab.
`agents/:slug` opens an agent (the API's definition), `sessions/:id` a session (the API's agent).
Pages use `web/lib/client/` for reads and `web/components/obs/` for shared controls and the detail drawer.
Charts use `ObsChart` and its presets in `components/obs/chart.tsx`. See Charts in the gallery.
Pages share `OpenIssuesSection`, `ActivityGrid`, `ConfigMarkers` with `useConfigChanges`, and `WorthALook` with
the usual ranges in `web/lib/usual-range.ts`.

## Components: which to use

- **Page tops.** `PageHeader` on a list page: title, an `InfoTip`, one plain sentence (no links), at most one primary
  and one secondary action; more go in a `…` `RowMenu`. Its primary hides while the list is empty. `DetailHeader` on a
  detail page (an agent, a repository), identical on both: breadcrumb; title, InfoTip, status and actions on one line;
  one meta line; then `LinkTabs`. `TabIntro` is the first line inside a tab: a sentence and the tab's add action, a
  default `Button` whose verb matches its empty state.
- **Surfaces.** A `Card` is a titled panel for charts and summaries (20px padding). Collections sit in a `TableFrame`,
  flush; never a table inside a Card, never a card in a card. Siblings share frame, padding and header style; panels
  sit 16px apart, sections 40px. Settings pages are a column of `SettingsSection`s (16/600 title, one sentence, actions,
  then a Card of `SettingsRows` or a TableFrame).
- **Empty.** `EmptyState`: icon, what the thing is, one sentence, one primary action, a docs link that names its page.
- **Forms.** A `Dialog` for three fields or fewer (`mobile="sheet"` for any form: a bottom sheet on phones, its footer
  stuck to the bottom); a right `Sheet` for longer ones (`SheetBody` scrolls, `SheetFooter` stays; on phones it rises
  as a bottom sheet 90% of the screen tall whatever it holds, so it never jumps). Cancel first, the primary last. One
  Save per section. A field you can leave empty is `<Label optional>` ("(optional)", muted) and nothing else marks it;
  helper text says what happens if it's empty. `Advanced` closes the fields most people leave alone and names what's
  inside ("Advanced · repository, model key set"). The submit button is never disabled for missing input, only while
  it works: Create or Save checks the form, says what's missing under each field (`aria-invalid`, a red line in place
  of the helper), and focuses the first one (`revealFirstInvalid`).
- **Choices.** Four or fewer short options: `ToggleGroup` (segmented; outlined in ink when chosen). Choosing a kind
  before its fields: `RadioGroupCard` (2px ink border and an 8px ink square when chosen). `Checkbox` for many-of;
  `Select` for longer lists; `DefinitionCombobox` for a definition (searchable, grouped, with the agents that use it);
  `ModelCombobox` for models (grouped by provider, prices per 1M, unavailable models disabled with the reason);
  `ToolPicker` for tools (everyday ones first, "More tools · human" closed below, and tools it doesn't list are always
  kept).
- **Shown once.** `SecretReveal` for API keys, webhook signing secrets and channel secrets: "Shown once", the value in
  mono, the primary Copy, one sentence on where to keep it, a docs link; then a secondary Done or Continue.
- **Help.** `InfoTip` opens on hover (150ms, with a grace so the pointer can move in), on focus and on tap: two plain
  sentences, then a `DocsLink` that names its page ("Agents docs ↗"), never "Learn more". `Tooltip` for a short fact
  (a bar's day and spend, a full timestamp); never a native `title`.
- **Buttons.** `Button` sizes: `lg` 40/14 (first-run steps), `default` 32/13 (headers, dialogs, empty states, tab
  actions), `sm` 28/13 (toolbars, alerts), `icon` 32, `icon-sm` 28. One primary per view; adjacent buttons share a
  size. Destructive (solid red) only confirms a delete, discards edits, or sits in a Danger zone; Stop run confirms in
  the primary style. `PixelButton` only for sign-in, the first-key moment and checkout.
- **Disclosure.** `Collapsible`, `Accordion` and `Advanced` animate height and opacity in 150ms ease-out, both ways,
  and snap under reduced motion. Progressive disclosure first: what it is, why, one action; the rest nested.
- **Data.** `CodeBlock` (header bar, copy, folds past 320px; with tab rows and a tool approval's long argument values, the only things that scroll sideways),
  `Tag` (data in a box, mono, its own case), `RelativeTime` (relative, with the absolute time in a tooltip), and
  `web/lib/format.ts` (money to 2 decimals and "<$0.01", 4 decimals only in tooltips; tokens compact, "56.6K"; history
  dates "Nov 30, 10:16 PM"). Charts are plain SVG bars on Overview and Usage only, one per UTC day, with a tooltip per
  bar beside it, a peak and an average label.

## Tables

One standard, in `components/ui/table.tsx`, for every table:

- Rows are 44px at least, 52px with a second line (`TableRow lines={2}`). Cells are inset 12px on both sides, first and
  last included, in a bare frame or a panel. Rows that stack into cards on phones add `max-sm:h-auto`; nothing else
  scrolls sideways.
- The row's own name, first column, is Figtree 14/500 (`TableName`), with a muted 13px second line (`TableMeta`).
  A model id is Geist Mono even as a row's name (13/500). Identifiers in other columns (model ids, definition names,
  key prefixes, refs) are Geist Mono 12px. Nothing in a row makes it taller: a copy button beside a name is 20px, and
  tags that don't fit show the first ones and "+N", with all of them in a `Tooltip`.
- A reference to another object (an agent, a definition, a repository) is a `RefLink`: plain mono text, underlined on
  hover, opening it.
- Numbers and times are right-aligned in tabular figures (`numeric` on the head and its cells), and a column has one
  alignment on every page.
- An empty cell is a muted en dash (`EmptyCell`), never blank, "-", "None" or "Never".
- The whole row opens its detail when there is one; the last column is a `RowMenu`, destructive items last after a
  rule, each with one line on what it does.

## Status

`web/lib/status.ts` and `Status` (`components/status.tsx`). A badge (Silkscreen, `StatusBadge`) only for a state that is
live or needs you: Running (blue pixel), Failed (red), and plan names. Queued is not a badge: it is a hollow square plus the word, like Running's blue square and Waiting's ink one (`StatusDot` tone `hollow`), and its last activity reads "Queued 9 min". Normal states are muted words, never a
badge and never blank: an agent reads its latest run (Waiting, then Running, then Failed), and is otherwise "Idle", one
word everywhere, whether its latest run finished or it has none to report (lists' "Last run" then shows "–"; agents
report from their next run after the update that added it), a finished run "Done", a cancelled one "Stopped", one
paused for a reply "Waiting", a channel "Ready" or "Off" (its Needs setup, Not paired, Disconnected and Can't reply
are badges), a webhook "Ready" or "Off" (Failed when its latest delivery failed). One word per state: "Running", never
"Working" or "busy". Failures show their class and time ("Model error · 2h ago", "Server error (500) · 2h ago"); the
message is in the run sheet.

**Waiting** is an agent whose latest run paused for a reply (`input_required`: an `ask_human` question, a tool
approval, an MCP form or sign-in, a tool the account's app runs). It's a normal state, not an alarm, because the reply
is rarely the reader's to give: in a channel conversation the person who wrote replies there; for a user the account's
app named (the run's `actor`), only that app may reply; only when no one was named can anyone on the account. The list
API doesn't say which, so nothing claims it's the reader's job and nothing hides it either (`web/lib/inputs.ts` reads
each one's run and input):

- Overview has no panel for it: the Agents panel keeps waiting agents in their place, muted, and its title row links
  "21 waiting for a reply" to the Agents list's **Waiting** filter.
- Under Waiting, a line says "Under each status: who's expected to reply", and each row shows its question and who's
  expected to reply ("You or your app replies", "Your app's user replies", "Sender replies in Slack") with the time.
  A list slot says who's *expected* to reply, so with no one named it never says "Anyone on your account": most of
  those are an app's conversation whose app named no user. Only the agent's page says who *can* reply. A channel's
  waiting conversations fold into one row per channel at the end ("Senders reply in Slack"), as quiet ones do under
  All, so the rows left on their own are the ones that may be the reader's.
- On the agent's Chat, the card says what it asks, who replies, and "With no reply by <date>, it goes on without one"
  (inputs expire after 14 days). It offers Reply (the agent's suggested replies as buttons first) or Approve and Deny
  only where the console may: at once when no one was named, behind "Reply here instead" in a channel conversation,
  not at all for an app's user (the API refuses the console there; the card links the docs). Typing in the composer
  while a question is open says that sending cancels it.
- The word is **reply** ("Waiting for a reply", "Reply here instead"), never "needs input", "needs you" or "answer".

Until the API says who an input is addressed to, the count on the sidebar's Agents item (an ink square and the
number; a square on the phone's menu button) holds only the agents whose **latest run failed**.

## Copy

Say what it does for the reader, in plain words and sentence case. One noun per concept. No infrastructure in UI copy
(Durable Objects, Firecracker, Cloudflare, queues, copy-on-write, HMAC, upsert, API paths); an InfoTip or the docs can
name an API term when someone needs it. En dash "–" for an empty value.

| Concept | Say |
| --- | --- |
| an agent | "An agent is one ongoing conversation with its own memory and files. Make one per job, or one per user or ticket when each needs its own memory." Said once, in `web/lib/agents.ts` (`AGENT_IS`, `AGENT_PATTERNS`) |
| the agent's `key` | **Name** ("Your code uses this name to find the agent") |
| an agent a channel made | its channel's name, then the conversation, muted ("support-slack · C05SUPPORT_…"); a channel's test agent isn't listed |
| tenant | **account**, "Account ID"; to the people on it, the **team** |
| team roles | **Admin** and **Member**, said once (`ROLE_DESCRIPTIONS` in `web/lib/team.ts`): "Admins manage people and billing." Never owner, seat or user |
| inviting | **Invite people**; an unanswered one is an **invite**, its link the **invite link**; **Resend**, **Revoke** (never cancel or delete); adding people is **free**, so say so where you invite |
| built-in suites | **Tools** |
| provider key, BYOK | **your own model key**; "provider key" on Models only |
| model providers | their proper names (`web/lib/providers.ts`); `openai` is **OpenAI** (an API key), `openai-codex` is **ChatGPT plan** (Codex models, a ChatGPT access token) |
| API key prefix `cr_live_` | every key is **live**: "there's no test mode" |
| key scope | **Model key set** |
| `camelrun/default`, the account's default model | **Account default**, with the model it runs on today: "Account default (azure/gpt-6-luna)"; an agent on it **follows the default** (in lists, "azure/gpt-6-luna · default"); one with its own model **has a model of its own**. With none set, **Platform default**. Never show the alias |
| platform key | **Included** ("billed from your credit") |
| vm time, sandbox time, agent time | **Running time** ("agents at work"), the last row of any model list, under a rule |
| responses | **Model calls** |
| compact, reset context, abort, fork | **Summarize history, Clear conversation, Stop run, Duplicate** |
| `input_required`, a pending input, `ask_human` | **Waiting**, **waiting for a reply**; what it asks is its **question** (an **approval** for a tool); never "needs input" or "needs you" |
| usage tier | **Plan** |
| concurrency | **Running at once** ("2 of 10") |
| balance | **Credit** |
| buying credit, a checkout | **Add credit**; once paid, **Credit added**. "Top-up" means only the automatic kind |
| a channel, a webhook | **Add channel**, **Add webhook** (never "New"); who may write is **Who can use it** (Only me, Allowlist, Workspace, Anyone); **pair** to become its owner; **Turn off / Turn on**; an old JSON-posting row is **legacy** (webhooks are events out) |
| a channel's scope | **Conversations** ("One agent per thread"; Telegram has no threads: "One agent per chat or topic") |
| camelRun v2 | **camelRun**, never "v2" |
| the API key variable | `CAMELRUN_API_KEY`, as `docs/quickstart.md` has it |

## Guardrails

`console/test/design-guardrails.test.ts` runs with the console suite and fails the build on what this file rules out:
Radix imports, Base UI imported into a page, `asChild`, bare `rounded`, Tailwind palette colors, native
select/checkbox/radio/datalist, and `size="xs"`. Its allowance list is empty and stays empty: fix the code, never add
an exception.

## Base UI

Primitives are Base UI (`@base-ui/react`), rebuilt with our look in `components/ui/*`; pages import only from there.

- `render={<Link to="…" />}`, never `asChild`. Menu items use `onClick`. `onOpenChange(open, details)`.
- State lives in data attributes: `data-open`/`data-closed`, `data-popup-open`, `data-panel-open`, `data-checked`,
  `data-pressed`, `data-highlighted`, `data-starting-style`/`data-ending-style` (animations), `data-nested-dialog-open`.
  CSS variables: `--anchor-width`, `--available-height`, `--collapsible-panel-height`, `--accordion-panel-height`.
- `ToggleGroup` and `Accordion` values are arrays. Checkbox and Radio render spans: wrap them in a `<label>`. Tooltip
  triggers render a button (`render={<span />}` for plain text). `SelectValue` reads labels from direct `SelectItem`
  children, otherwise pass `items`. Collapsible and Accordion content unmounts when closed.
- React clicks bubble through portals: stop propagation inside clickable rows (`RowMenu` and `RefLink` do).
- Dialogs and sheets send focus back to what opened them (`web/lib/focus.ts`), even when that was a menu item or code.
