### Security: extend `verify.env` scrubbing to hex, octal, reversed, base64url, and wrapped base64 forms

- Extended the core verify scrubber (`v2/worker/src/lib/verify-scrub.ts`) with linear-time span scanners (no
  backtracking regexes) covering hex dumps (contiguous, space/colon/dash/comma/`0x`/`\x`-separated, upper/lower/mixed
  case, `od -tx1`, `xxd`, `xxd -p`, `hexdump -C`), octal dumps (`od -b`, `od -An -to1`, separated and contiguous),
  reversed values (and reversed hex/base64), base64url (padded and unpadded), and whitespace/line-wrapped base64.
- Added read-time scrubbing for stored `run_verification` events in `v2/worker/src/agent/events.ts` using each run's
  stored `verify.env`, plus defense-in-depth scrubbing on `recordAndBroadcastEvent`, covering `GET /v2/agents/:key/events`
  (JSON and SSE), WebSocket broadcasts, and compatibility facades that read core events.
