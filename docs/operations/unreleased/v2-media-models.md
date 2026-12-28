### File transcription and OpenAI media models

`POST /v2/transcriptions` and the hosted MCP `media_write` tool now default to `gpt-transcribe`
at $0.0045 per minute on platform credit. Send the same file, language hint and prompt.
The response keeps `text`, `language`, `durationSeconds`, `model`, `id` and `costUsd` without
word timestamps or speaker labels. Explicit `whisper-1` keeps its $0.006 per minute rate
until OpenAI retires it on February 26, 2027.

OpenAI retires the `/v2/speech` default and both `tts-1` models on January 6, 2027.
Direct OpenAI requests then return `model_retired`. For live conversations, use
`POST /v2/voice/calls` with a WebRTC offer. Check voice support, pricing, retention and
wording before switching. Realtime cannot replace a speech model on the file endpoint.

Priced OpenAI media IDs also work with an `openai/` prefix. The TypeScript SDK exposes
the media ID and cost from the speech response headers.
