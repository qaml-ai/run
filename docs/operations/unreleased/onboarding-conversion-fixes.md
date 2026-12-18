### Onboarding improvements

- Hosted MCP `list_agents` returns the same `next_step` as `whoami` when an unfiltered request finds no agents in the account.
- The welcome email explains starter credit, shows three ways to build a first agent, and invites readers to reply or book time with Miguel.
- The console proxy accepts `PATCH /v3/sessions/:id/model` so signed-in users can switch a session's model.
- Companion console updates explain starter credit on Models, in the model picker, and when creating or configuring agents and sessions. A `402 insufficient_credits` response offers a one-click switch to Luna in v3 Session conversations and legacy Agent chat.
- Get started Step 3 clarifies which endpoints to use with the Anthropic and OpenAI Agents SDKs.
