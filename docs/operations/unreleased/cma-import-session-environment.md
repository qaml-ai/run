### Imported Managed Agents sessions come with their environment, or say why they can't run

A Claude Managed Agents import used to give a session whose environment was not in the import no network access, and
the session ran anyway: its tools failed and nothing said why. Now:

- A session's environment is imported first. One a whole-account import did not list (archived at Anthropic, without
  `include_archived`) is read by id and imported before the session, so the session runs under its networking and
  packages.
- A session whose environment Anthropic does not have is still copied with its transcript, but its report item is
  `needs_action`, with the reason and what to do. It takes no new messages: `POST /anthropic/v1/sessions/:id/events`
  answers `400 invalid_request_error` naming the missing environment, and `GET` on the session shows
  `camelrun_needs_action: { type: "environment_missing", message }`.
- If the environment later exists at Anthropic, importing again with `session_ids: ["<session id>"]` brings it; the
  session's next message applies the environment's policy to its agent and runs. Otherwise start a new session on an
  environment in camelRun.

The mark is a field on the facade's session document (`environmentMissing`), read and written only by the Worker, so
the deferred Durable Object rollout does not matter. A session imported before this release is checked once, at its
next event: if its environment is in camelRun it runs as before; if not, it is marked and refused the same way,
instead of running on with no network.
