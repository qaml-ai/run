### A reason with a declined input, everywhere

`message` on `POST /v2/agents/:idOrKey/inputs/:inputId` (the reason for a decline, at most 4,000 characters) now works
from every client and for every kind of input:

- The TypeScript SDK's `agent.answerInput(inputId, { approved: false, message })` takes it (new `AnswerInputPayload`
  type), and so does the Hosted MCP `answer_input` tool.
- A declined question (`ask_human`) now gives the model `The user declined to answer: <message>`, and a declined client
  tool `Client tool '<name>' was declined by the client: <message>`. Before, both dropped the reason; a denied approval
  already passed it on (`Tool '<name>' was denied by human: <message>`).
- `message` with anything other than `approved: false` is now `400 invalid_request`, where before it was ignored.
