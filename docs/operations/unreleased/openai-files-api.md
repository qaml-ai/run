### OpenAI Agents API: the Files API and `file_id`

The OpenAI facade (`/openai/v1`) serves the Files API: `client.files.create` (purposes `user_data`, `vision` and
`assistants`, up to 20 MiB, `expires_after`), `retrieve`, `list`, `content` and `delete`, with OpenAI's `File` objects.
Files are stored as the Managed Agents facade stores its own: the bytes in the media R2 bucket, the object in the
tenant's TenantDO. `batch`, `fine-tune` and `evals` uploads are a 400.

A `file_id` now works where the Agents API takes one:

- `input_image` parts of a session's input and of `agent.session.input.message` (until now a 400);
- `environment.files` of type `file_id`, copied into the session's workspace before its first turn (until now a 400);
- function tool outputs: `agent.session.input.tool_result` takes `input_image` parts (`file_id` or a data or https
  URL), which reach the model as images and show again in the `function_call_output` item (until now a 400).

A missing or another tenant's `file_id` is OpenAI's 404 naming the part, and no session is created. The importer
(`POST /openai/v1/_camelrun/import`) copies the customer's Files API files with their ids (`include.files`).
Coverage: `v2/docs/compat/openai-agents.md` ("Files API").
