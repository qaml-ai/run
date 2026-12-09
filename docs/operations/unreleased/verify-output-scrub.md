### Security: scrub `verify.env` values out of recorded verification output

- Verification `stdout`, `stderr`, `error.message`, and `command` are now scrubbed of known `verify.env` values (4+
  characters; exact match plus shell-escaped, JSON-escaped, URL-encoded, and UTF-8 base64 forms, longest first)
  replaced with `"***"` before head/tail truncation, SQLite storage in `runs.verification_json`, and `run_verification`
  event emission (`v2/worker/src/lib/run-verify.ts`, `v2/worker/src/pi/engine-verify.ts`).
- Run reads (`v2/worker/src/agent/runs.ts`, `v2/worker/src/lib/redact.ts`) also scrub known `verify.env` values out of
  `run.verify.command` and `run.verification` at read time without modifying stored specs, while keeping agent and
  definition `verify.command` lossless for read-modify-write and run-level `command`/`cwd` matching.
- Values shorter than 4 characters (including empty strings) are skipped to avoid mangling short output tokens. Verify
  pass/fail status and exit codes are unaffected.
