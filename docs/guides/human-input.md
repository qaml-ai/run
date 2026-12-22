# Human input

A run can stop and wait for a person: the model asks a question, or a tool needs approval before it runs. The tool
call parks, the run's status becomes `input_required`, and the run lists the `inputs` it waits on. While it waits the
run holds no concurrency slot and accrues no agent time. Answering the last pending input resumes the same run.

The protocol is in the [v2 API reference](../../v2/docs/API_V2.md) (`POST /v2/agents/:idOrKey/inputs/:inputId`,
`approvalRequired`, client tools).

## Where inputs come from

- **Questions.** With `builtins: ["human"]` the agent has `ask_human` (`{ question, options? }`). Its input has
  `kind: "question"` and `prompt: { question, options?, args }`. The answer becomes the tool result: a string as is,
  anything else as JSON.
- **Approvals.** A custom tool with `requiresApproval: true`, or any tool named in the agent's `approvalRequired`
  (builtins such as `bash`, `write` or `web_fetch`, custom tools, MCP tools as `server__tool`, a trailing `*` for a
  prefix and `!name` to exempt one tool), waits for an approval before each call. Its input has `kind: "approval"`
  and `prompt: { tool, args, message, summary?, person? }`. A custom tool can set `approvalSummary` to text such as
  `Refund ${{amount}}` or `{{summary}}` for a string argument supplied by the model. See
  [approval summaries](../v3/README.md#approval-summaries).
- **Client tools.** A custom tool with `client: true` and no `url`, when no WebSocket client registered it, parks on a
  `question` input whose `prompt` is `{ clientTool: true, tool, args }`. The answer is the tool result.
- **MCP servers.** An MCP server with `auth: { type: "runtime" }` can ask for an approval or an elicitation (a form
  or a URL to open). The server can send `{"method":"agent-runtime/approval","summary":"Refund $240"}`
  in `inputRequests`. An elicitation is a `question` input with `prompt: { tool, question, elicitation }`.

## Answering

```sh
curl -X POST "$CAMELRUN_URL/v2/agents/support/inputs/$INPUT_ID" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "approved": true }'
```

The body is `{ approved?, answer?, message?, wait? }`:

- `approved` answers an approval. `false` blocks the call, and the model reads `Tool 'x' was denied by human`, with
  `message` added as the reason. `approved: false` on a question declines it.
- `message` is the reason for a decline (a string of at most 4,000 characters), sent only with `approved: false`;
  with anything else it is `400 invalid_request`. The model reads it with the denial: `Tool 'x' was denied by human:
  <message>` for an approval, `The user declined to answer: <message>` for a question, `Client tool 'x' was declined by
  the client: <message>` for a client tool.
- `answer` answers a question (any JSON, at most 1,000,000 bytes, else `413 input_answer_too_large`).
- `wait` (default `true`) returns the run record once the resumed run settles; `false` returns at once.

With the SDK: `await agent.answerInput(inputId, { approved: true })`, `{ answer: "..." }`, or
`{ approved: false, message: "Not on production." }`. The hosted MCP server's `list_inputs` (including
`workflowWaits[]` from parked background workflows) and `answer_input` (accepting `inputId` or `waitId`, plus
`actor`) handle both paused runs and parked workflows.

`GET /v2/agents/:idOrKey/inputs` lists the runs that wait on input alongside `workflowWaits[]`.
`POST /v2/agents/:idOrKey/inputs/:inputId` also answers a parked workflow wait when no run owns that id. The event
stream has `input_required` (with the input) when one opens and `input_resolved` (`{ id, status }`) when it closes.

A form's `answer` is an object with the fields its `prompt.elicitation.requestedSchema` names. A sign-in (a URL to open)
takes `{ "approved": true }` once the person has finished on the page. `{ "approved": false }` declines either.

An input that is no longer pending answers `409 input_already_resolved`, an expired one `410 input_expired`, an
unknown one `404 input_not_found`.

## Who may answer

A tenant API key, or the agent's own scoped token. A run started with an `actor` takes answers only from a tenant
credential that sends the same `actor` (`403 input_actor_mismatch` otherwise); an agent token cannot set `actor`.

A channel turn (a message on a Telegram, Slack or email channel) has the sender as its `actor`. Its inputs also take an
answer from a tenant credential that sends no `actor`, such as the console, recorded as answered by `account`. On the
channel itself, the channel decides who may answer ([Approvals and questions](channels.md#approvals-and-questions))
and records who did: an approval's `by.id` names the owner or approver who gave it, not the person who asked.

## In the console

A waiting run is answered on its session's page:

- **Questions and approvals** by anyone who can open the session.
- **Forms** by anyone who can open the session. The page draws the fields MCP allows in a form: text (with the email,
  web address, date and date-time formats), numbers, yes or no, and choosing one or several from a list. A form with
  anything else, such as a nested object, is answered through the API.
- **Sign-ins** only by the member who sent the message that started the run, in the browser they sent it from, and only
  in a session of their own. For every other run (a customer's, a teammate's, a schedule's, one started through the API)
  the console says who needs to sign in and never shows the page's address. On a channel they finish it there
  ([Approvals and questions](channels.md#approvals-and-questions)); a run your app started is yours to finish through
  the API, by showing the page to that person.

Whoever opens a sign-in page connects their own account, and it stays with the session: a signed MCP server gets the
same `sub` whoever sent the message ([Identity](tools.md#identity-who-a-call-is-for)). So in a session that belongs to
someone else, the console doesn't show the page even on a run you started, including one from **Run again**. You can
decline there, and try the sign-in in a session of your own. A session counts as someone else's when it has a
`toolIdentity`, answers a channel, is named after a person or an email address, or has a run that names an `actor`. Set
`toolIdentity` or send an `actor` in your customers' sessions, so the console can tell.

## Waiting, and giving up

An input expires 14 days after it opened. An expired question gives the model an error result (`Human input request
expired before a response arrived.`); an expired approval blocks the call and tells the model no one answered. Either
way the run goes on.

A new message normally supersedes a run parked on input: the input is closed and a new run starts. With
`"whileRunning": "steer"` and `"supersedeInputs": false` the message joins the parked run instead, and the input stays
pending (see `POST /v2/agents/:idOrKey/runs` in the API reference).
