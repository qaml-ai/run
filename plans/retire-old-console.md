# Retire the old console: inventory

Source of truth: `console/web/lib/nav.ts` (`routeFor` / `redirectFor` with `preview` on or off), `console/web/main.tsx`,
`console/web/lib/preview.ts`. "Old" is what `?preview=off` served. "New" has been the default since 2026-12-18.

## 1. Routes: old page and its new home

| URL (under /console/) | Old console served | New console serves | After this change |
|---|---|---|---|
| `` and `overview` | OverviewPage | Home, Overview tab | Home |
| `usage` | UsagePage (daily spend, spend breakdown, Limits card) | Home, Usage tab (and Spend tab) | Home Usage. Limits card dropped (see 2B) |
| `agents` | AgentsPage | AgentsListPage | Agents list |
| `agents/<slug>` (definition) | AgentPage, Chat tab | AgentDetailPage | Agent page |
| `agents/agt_*` (runtime id) | AgentPage, Chat tab | redirect to `sessions/agt_*` | unchanged redirect |
| `agents/agt_*/<tab>` | AgentPage tabs | redirect to `sessions/agt_*/<tab>` | unchanged redirect |
| `agents/<slug>/<tab>` | AgentPage tabs | redirect to Home | now redirects to `agents/<slug>` (query and hash kept) |
| `agents?show=needs-you` | old filter | redirects to `agents?show=waiting` | unchanged |
| `agents?new=1`, `agents?show=...` | create sheet / filter | redirect to Home (drawers) | unchanged |
| `definitions` | DefinitionsPage list | redirect to `agents` | unchanged; the list page is deleted, `DefinitionSheet` stays |
| `evals`, `experiments`, `start`, `repos[/id[/tab]]`, `integrations/*`, `models`, `api-keys`, `settings/*` | shared pages with `usePreview()` branches | same pages | same pages, branches collapsed to the new console's |
| `sessions`, `sessions/<id>[/tab]`, `spend`, `issues`, `outcomes` | not found | new pages | unchanged |
| legacy shorthands (`tokens`, `billing`, `account`, `team`, `telemetry`, `channels`, `webhooks`, `quickstart`, `inbox`, `workspaces`, `computers`, `signup`, `volumes`) | redirect | same | unchanged |
| `?preview=on` / `?preview=off` | switched consoles | nothing | ignored |

Old-only code deleted: `lib/preview.ts`, `pages/overview.tsx`, `pages/agents.tsx`, `pages/agent.tsx`,
`pages/agent-chat.tsx`, `pages/usage.tsx`, `DefinitionsPage`, the old sidebar items, the `preview:` Tailwind variant
and `data-preview`, `test/use-old-console.ts` and the suites that tested only old pages.

## 2. Gaps

**A. File attachments in chat.** Ported to the new session composer first (PR #2120).

**B. Limits card on the old Usage page.** Dropped by decision. Issues already raises refusals (concurrency limit, rate
limit, spend limit, full queue) as "Refused" issues, and queue waits as the Queued issue. A run that expired in the
queue fails with `admission_queue_timeout`, which `error-normalizer.ts` classifies as layer `admission`, category
`admission_queue`, so it lands in a Refused issue group (worded "a full queue"). Not built: a dedicated "expired in the
queue" wording, and wait-time (p90) numbers.

## 3. Inbound links

Server-built run links (`agents/<id>/runs?run=...` from `v2/shared/run-link.ts`, used by the worker's issue, SQL and
admission-event links and documented in `v2/docs/API_V2.md`) keep working through the redirects above. Stripe, OAuth and
email links to `billing`, `settings/billing`, `models`, `account`, `agents` and `integrations/channels` are current or
redirected. Nothing under `v2/`, `packages/` or `docs/` links to an old-only URL.
