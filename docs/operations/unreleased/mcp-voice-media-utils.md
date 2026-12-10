### Hosted MCP tools for voice calls, media, presets and utilities

The tenant Hosted MCP server (`/mcp` and `/v2/mcp`) now exposes six resource-grouped tools covering 22 native REST routes in `v2/worker/src/hosted-mcp-media.ts`:

- `voice_calls_read` (`list`, `get`) and `voice_calls_write` (`create`, `update`, `end` with `confirm: true`, `transcript`) backed by a Response-free shared `v2/worker/src/voice-service.ts` core.
- `media_read` (`get_media`, `search_voices`, `moderate_image`) and `media_write` (`transcribe`, `speech`, `generate_image`, `upload_media`, `render_svg`, `delete_media` with `confirm: true`) backed by `v2/worker/src/media-core.ts`. Generated speech (`tts_*`), generated/edited images (`img_*`), uploads, and rendered SVGs return `mediaId` and signed or canonical `/v2/media/:id` / `/v2/images/:id` URLs instead of large inline base64 payloads, and `GET /v2/media/:id` now serves owner-authenticated or signed-URL speech audio (`tts_*`) alongside images.
- `utilities_read` (`list_presets`, `get_preset`, `translate_dockerfile`) and `utilities_run` (`run_stateless` via `runStateless` in `v2/worker/src/stateless-run.ts`, `classify_decision`). Inline `run_stateless` custom tools disallow plaintext `headers` over MCP.
- All replies pass through `boundMediaJsonReply` (<= 40 KB valid UTF-8 JSON with metadata/pagination fields first) and enforce the same REST scope, OAuth, tenant isolation, and billing/funding guards.

See `docs/guides/mcp-server.md` and `v2/docs/API_V2.md`.

#### Config changes

No new environment variable, secret or binding.
