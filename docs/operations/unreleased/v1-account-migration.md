### v1 accounts move into v2 at sign-in, once

A person who used camelRun v1 gets that account's unused credit, definitions, agents and schedules in their v2 account when they sign in with GitHub or Google (behind `V1_MIGRATION=claim`; production ships `off`). Matching uses
the Google sub, the GitHub numeric id and provider-verified emails, never a username. Unused paid credit moves in full;
the unused free grant moves only for people without the v2 starter credit, capped at $5 per person. A v1 model with no
v2 equivalent keeps its definition with "model needs choosing" and is never swapped for the default. API keys,
provider keys, channels, webhooks and chat history do not move. **Settings → Account** has "Link a previous
camelRun account" (**Link it** on the **Previous account** row), and the console shows what moved once. Operators get a dry run and a claim at `/v2/admin/ops/v1-migration/:v1tenant`. Abuse accounts
from v1 are excluded, and a new sign-up that matches one gets no starter credit.

Also: domains from v1 signup abuse join the disposable-email blocklist (`v2/worker/src/data/disposable-email-domains.local.ts`),
and ops counts two staff GitHub logins as staff. See `v2/docs/V1_MIGRATION.md`.
