# Human input

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

A run can stop and wait for a person: the model asks a question, a tool needs
approval before it runs, or a tool asks for a form or a setup step. The call that
needs the person stays open and the run **suspends**: it ends with
`status: "input_required"` and the `inputs` it waits on, the agent goes to sleep
(nothing is billed while it waits), and once the last input is answered, from any
process, the turn resumes. The model sees an ordinary tool call and result, told
who answered and how long it took. If no one answers within 15 minutes (the
default), the runtime answers for the person and the turn goes on: see
[Waiting, and giving up](#waiting-and-giving-up).

```ts
let run = await agent.run("Delete the staging database", { user: "alice" });
while (run.status === "input_required") {
  const input = run.inputs[0];
  console.log(input.kind, input.message);          // "approval", "Allow db__drop to run?"
  run = await input.answer(true, { from: "alice" }); // resolves with the resumed run
}
console.log(run.text);
```

```python
run = await agent.run("Delete the staging database", user="alice")
while run.status == "input_required":
    run = await run.inputs[0].answer(True, from_="alice")
print(run.text)
```

## Where inputs come from

- **Approvals.** A tool with `needsApproval: true` (`@tool(needs_approval=True)`),
  or a function of its arguments deciding per call, is approved before each call.
  A definition's sources take an approval policy:
  `"approval": {"default": "never" | "always" | "destructive" | "judged", "tools": {"delete_repo": "always"}}`
  (`destructive`: MCP tools annotated `destructiveHint`, OpenAPI operations other
  than GET, HEAD and OPTIONS; OpenAPI also takes `"methods": ["POST", "DELETE"]`;
  `judged`: below). The person sees the real call: the tool, its source and its
  arguments. An approved call runs with exactly those arguments, and carries the
  approval (`context.identity.approval`), so a tool can require it; a declined
  call never runs.
- **Judged approvals.** `"approval": {"default": "judged"}` asks a decision
  model (the `decide` model, TypeSafe's Jev, about 0.3 s and $0.00003 a call)
  about each call instead of a person. It reads the request that started the
  run, the tool and the call's arguments, and answers three yes/no questions.
  An ordinary, reversible call runs with nobody in the loop; a call that may
  irreversibly delete or rewrite what already existed, write to production or
  change permissions or security asks the person, as `always` does; a call that
  would send credentials, secrets or private data outside the user's systems
  **does not run**, and nobody is asked. The model reads
  `Permission to use <tool> has been denied: …` as the call's result. A denial
  is not remembered: a later call is judged on its own, so a rewritten retry is
  judged too, not automatically refused. A judge that cannot answer (no
  OpenRouter key, a spent limit, a provider failure, an answer it cannot read)
  asks the person, as does one shown arguments past its limit (8,000 characters),
  and so does a turn with no request of its own, such as a prompt sent with no text:
  only a request can authorize a call, so without one the person decides. A
  judged call is never allowed unjudged. Judged calls are billed as decisions
  are (`kind: "decision"`), an end user's credit holds and settles them the same
  way, and a denial shows in a run's outcome as `tool_error`. Judged tools keep their configured exposure, and a
  call from code that needs a person pauses the turn as a direct call does.
- **Questions.** The `ask_user` built-in (`"builtins": ["ask_user"]` on the
  agent or its definition) lets the model ask 1 to 4 multiple-choice questions, with free text
  allowed where it says so.
- **Decisions.** With `"builtins": ["request_decision"]`, the model asks and keeps working.
  Use this for always-on agents. Each request takes `title`, `body`, optional `options`, and an
  optional `key`. Reusing a key withdraws the earlier pending decision. New messages never cancel it.
  All answers in one batch to the same agent arrive in one later `<decision_answer>` notice.
- **The tool itself.** `context.confirm(message)`, `context.ask(message,
  schema)` (a flat form) and `context.requireUrl(url, message)` (a step on an
  https page: connect an account, sign something). An ask ends the call; once the
  person answers, the runtime calls the tool again with the same arguments and the
  ask returns the answer. **Everything before an ask runs again then**, so ask
  first and act after, and key side effects by `context.idempotencyKey`, which is
  the same on both calls.

```ts
const deleteApp = tool({
  description: "Delete an app", input: schema.Object({ app: schema.String() }),
  execute: async ({ app }, context) => {
    if (!await context.confirm(`Delete ${app}? Its URL stops working.`)) return { cancelled: true };
    return apps.delete(app, { idempotencyKey: context.idempotencyKey });
  },
});
```

A call from code asks the same way. The run ends `input_required` on that call
(its input's `toolCallId` is `<codemode call>/c<n>`), and the agent unloads while
it waits: no code slot, no memory, no model call. Once the person answers, the
script goes on from where it was: calls it had finished are not made again, and
the call that asked starts again with the answer (an approved call runs, a
question's call returns the answer, a tool gets its answers as above). Calls
from the same script that ask at once are one suspension, answered together.
An input no one answers in time gets the runtime's answer there, and the script
goes on: an approval's call rejects as a declined one does, and `ask_user`
returns `{answers: {}, timedOut: true, message}`. Inputs closed by an abort end
the `codemode` call as aborted, and a new message instead of an answer does the
same. A script's own
`timeout_ms` counts the wait; the runtime's deadline does not. Set
`exposure: "direct"` to always declare such a tool to the model as well.

## Answering

`input.answer(value, { from })` takes a plain value by the input's `kind`:

| kind | value |
| --- | --- |
| `approval` | `true` to approve, `false` to decline |
| `question` | the chosen option's label (or labels, or free text where allowed); for several questions, `{ "<question>": answer, … }` |
| `decision` | the chosen label or free text, as for a question |
| `form` | the fields, as an object (checked against the form's schema); a confirmation (`context.confirm`, a form without fields): `true` or `false` |
| `url` | `true` once the person has done what the page asks, else `false` |

`input.decline()` declines any input. Answering resolves with the resumed run, or,
when the run waits on other inputs too, with the run still `input_required`
listing those. Answering the same way twice is safe; a different answer to an
input already settled is a 409 that says how it settled.

For a decision, `answer()` returns a completed receipt without waiting for the agent's later notice turn.
Decision answers use the same REST paths. On Workers, send blocking answers and decision answers in separate
batches: a batch that mixes them returns 400 without answering any items.

Inputs outlive your process: answer later from anywhere.

- `agent.pendingInputs()` (Python `pending_inputs()`) lists an agent's waiting
  inputs, each with `answer()`.
- `agents.runtime.inbox()` returns a page (`items`, `cursor`, `counts`) of pending inputs across your
  agents. Pass the cursor to read the next page; use each item's `inputId` to answer through its agent.
- Over REST: `GET /v1/agents/:id/inputs?state=pending`, and `POST
  /v1/agents/:id/inputs/:inputId {action: "accept" | "decline" | "cancel",
  content?, from?}`. A question's `content` is `{answers: {"<question>":
  "<label>" | ["<label>"] | "<own words>"}}`, a form's its fields. It answers
  `{input, request}`, where `request` is the resumed run (null until the last
  input is answered): poll it like a prompt.
- `onInput` (`on_input`) on `upsert` hears each input as it is asked: return an
  answer to give it at once, or nothing to answer later.
- An MCP client talking to the agent through its [MCP endpoint](mcp-server.md)
  is asked through elicitation, when it supports it.
- The agent's events include `input_required` and `input_resolved`, and
  [webhooks](webhooks.md) `input.requested` and `input.resolved`.

## Who may answer

By default the person whose message started the turn (the run's `user`, or its
`actor`) and the definition's `humanInput.approvers`. An answer must say who is
answering (`from`) whenever the input names who may (`responders.audience`, or
the definition has approvers): the SDKs refuse to send one without it, and the
runtime refuses it with 400; a `from` who may not answer is a 403. The model has
no way to answer.

## Waiting, and giving up

- A new message to the agent supersedes its blocking inputs: their calls close
  with "Not answered: the user sent a new message instead", then the message runs.
- `agent.abort()` cancels them: their calls and the turn close without calling
  the model.
- Inputs expire after `humanInput.expiresInSeconds`: 900 (15 minutes) by
  default, 60 to 2,592,000 (30 days), never past the agent's own expiry. Then the
  runtime answers for the person, and the model goes on with its turn. The answer
  says it is automatic, not the user's:
  - an approval is **never** given: the call does not run, and its result is
    `The user did not respond in a timely manner, so this call was not approved
    and did not run. Continue without it, or ask again later.`;
  - `ask_user` returns `{"answers": {}, "timedOut": true, "message": "The user
    did not respond in a timely manner. Continue. …"}`;
  - a tool's own request (a form, a URL, `context.confirm`) is cancelled: the
    tool is not called again, and the model reads that the request was cancelled.

  The input's `state` is `expired`, its `answer.by` is `{system: "expired"}`, and
  the agent's `input_resolved` event and the `input.resolved` webhook say the
  same. An answer that comes later is a 409 (`This input expired: no one answered
  in time…`); send a new message instead.

Both asking tools accept `priority` (`urgent`, `high`, `normal`, or `low`), up to 32 `attachments`
(`{path, caption?}` in the agent's mounts), and https `links`. `ask_user` questions may name a
`recommended` option and its `reason`; either tool may supply `recommendation: {answer, reason}`.
The stored input includes these fields and `blocking`, `key`, and `version` where applicable.
Decisions expire after 7 days, or when the agent expires if sooner. Expiry cancels them unless the asking
agent sets `applyRecommendationOnExpiry: true` with a recommendation on that item. The same opt-in works
for `ask_user`. Approvals always refuse this flag. Expired decisions send a notice to the agent.

```json
{"name": "Ops", "builtins": ["ask_user"], "humanInput": {"expiresInSeconds": 86400, "approvers": ["slack:U0123"]},
 "mcpServers": [{"name": "github", "url": "…", "approval": {"tools": {"delete_repo": "always"}}}]}
```

## In a channel

In Slack or Telegram, a suspended turn's reply ends with its first input
as text: a question's numbered options, the call to approve, the URL, a
confirmation. The next message from someone allowed to answer, if it fits (an
option's number or label, `approve`/`yes` or `deny`/`no`, `done`), is the answer;
anything else is a new message. See [Channels](channels.md).

Set `humanInput: { unattended: "decline" }` on an agent or definition to decline approval requests immediately. The tool does not run. Questions, forms and URL steps still wait for input.

### Answer the inbox in a batch

`POST /v1/inbox/answers` takes `{requestId, answers}`. Use a new `requestId` for each
submission and reuse it to retrieve the same outcomes for seven days. Reusing a
key with different answers returns HTTP 409. Expired receipts are swept automatically. Each of the 1–100 answers
names the inbox item's `agent`, public `id`, and observed `version`, plus `action` and optional
`content`, `actor` or `from`. `accept: "recommended"` uses the stored recommendation
at that version. A changed version is a conflict.

The response is `{outcomes: [{id, outcome, status, retryable?, state?, by?, error?}]}` in request
order. Each item independently returns `answered` (202), `same` (200), `conflict`
(409), `forbidden` (403), `unknown` (404), `invalid` (400), or `unavailable` (503,
`retryable: true`); the batch returns 200. Retry unavailable items with a new request
key. A matching answer already recorded returns `same`, even with its old version.
Answers are checked at the input authority, including the responder policy, and
blocking inputs and decisions settle independently. One agent's decision answers
arrive together in one notice. The supplied agent routes each answer to its authority;
the inbox mirror does not authorize or settle answers.

TypeScript: `runtime.answerInbox(answers, requestId)`. Python, async or sync:
`runtime.answer_inbox(answers, request_id="review-1")`. CLI:
`camelrun inbox-answer '{"requestId":"review-1","answers":[{"agent":"client_...","id":"inp_...","version":1,"action":"accept","content":{"answers":{"Which region?":"EU"}},"actor":"alice"}]}'`.
