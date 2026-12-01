# Managed Agents: previews, images, files, session resources, threads and request ids

The Claude Managed Agents API (`/anthropic/v1`) now streams live previews of the agent's text: with `event_deltas[]=agent.message` the session stream (and the thread stream) sends Anthropic's `event_start` and `event_delta` frames before each `agent.message`. The buffered message and the event history are unchanged. Sessions created from now on name `agent.message` events `sevt_mp<seq>`; earlier sessions keep `sevt_m<seq>`.

`user.message` takes image blocks with `base64`, `url` or `file` sources. Images go to the model through camelRun's attachment path (fitted to the model's limits, quarantined if a provider refuses them). A model without image input answers with a 400.

The Files API (`/v1/files`: upload, list, retrieve, delete) and file session resources (on session create and `/v1/sessions/:id/resources`) are supported; mounted files are in the workspace at `/workspace/mnt/session/uploads/…`. `GET /v1/sessions/:id/threads` lists the session's primary thread, with its events and stream. Vaults, memory stores and deployments still answer with a 400.

Every response carries a `request-id` header, which the SDK reports as `request_id`. Sessions name their camelRun agent (`camelrun_agent_id`, `camelrun_agent_key`), event sends name the runs they started (`x-camelrun-run-id`), and `session.error` events carry `camelrun_run_id`. The compatibility guide `v2/docs/compat/anthropic-managed-agents.md` has a runnable quickstart, a fork walkthrough and how to trace a session.
