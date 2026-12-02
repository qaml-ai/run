# Compatibility date

Every v2 Worker runs on one compatibility date: **2026-11-05**. That covers the API Worker (production, pilot,
chiridion-staging, dev and example), ingress, svg-renderer, codemode-sandbox, scan-login-edge, self-host (wrangler,
celld and the workerd build) and every test's Miniflare or wrangler setup. `tests/config-docs.test.ts` ("one
compatibility date") fails when any of them differs from `worker/wrangler.production.jsonc`.

## Unified on 2026-12-02

Before that date the configs had drifted:

- Production, pilot, chiridion-staging, svg-renderer and celld were on 2026-11-05. They are unchanged.
- The dev `worker/wrangler.jsonc`, `self-host/wrangler.jsonc` and `codemode-sandbox` were on 2026-03-24, and most tests
  on 2026-03-01 or 2026-03-24. So tests ran on a different runtime from production. codemode-sandbox is deployed, so
  it gains the defaults between those dates: `enhanced_error_serialization`, `web_socket_auto_reply_to_close`,
  `durable_object_io_tasks_prevent_eviction`, `websocket_standard_binary_type`, the 2026-03-17 `nodejs_compat` module
  stubs and the stream backpressure fixes.
- Ingress was on 2026-11-19 and scan-login-edge on 2026-11-29. Moving them back to 2026-11-05 turns off four 2026-11-17
  defaults and two later ones:
  - `new_module_registry`, `pipe_to_backward_propagation`, `enable_request_signal` and
    `cache_option_preserves_cache_control` (2026-11-17);
  - `nodejs_process_version_24` (2026-11-24) and `udp_ingress` (2026-11-26).

  Neither Worker uses them: no `request.signal`, `pipeTo`/`pipeThrough`, `require()`, `process.version`,
  `cache: "no-…"` or UDP. Their tests already ran at 2026-11-10 at most, because the pinned workerd (1.20261103.1)
  supports dates only through then.

2026-11-05 was chosen over a later date because it is production's current date (no production change), and the
pinned workerd cannot run a later date in tests. To move past it, bump wrangler/miniflare/workerd first.

## Upcoming defaults

| Flag | Default from | Matters here |
|---|---|---|
| `temporal` | 2026-12-01 | no |
| `wasm_source_url_support` | 2026-12-01 | no (no wasm in the Worker bundles) |
| `fetch_redirect_error` | 2026-12-22 | checked, see below |
| `webcrypto_ed25519_spec_verify` | 2027-01-12 | no: Ed25519 is only used to sign (`crypto.ts`, `tool-identity.ts`), never `subtle.verify` |

### `fetch_redirect_error` (2026-12-22)

With this flag, `fetch()` and `Request` accept `redirect: "error"`: the request is sent, and a 301, 302, 303, 307
or 308 rejects with a `TypeError`. Without it, `redirect: "error"` throws before anything is sent.

`lib/no-redirect.ts` never asks for `"error"`. `fetchWithoutRedirects` and `fetchWithValidatedRedirects` always ask
with `"manual"` and refuse or validate each hop themselves. `tests/no-redirect-workerd.test.ts` runs both helpers in
workerd at 2026-11-05, with and without the flag. It checks that:

- a redirect is refused, with the hop never followed;
- a plain response passes through;
- validated redirects are followed hop by hop;
- a target that fails validation is never requested;
- `redirect: "error"` behaves as above.

Result on 2026-12-02 with workerd 1.20261201.1 (2026-12-01, the first that knows the flag): both variants pass, so
the helpers behave identically with the flag. The pinned workerd (1.20261103.1) does not know the flag, so CI skips
the flag variant until the toolchain is bumped. Nothing in `worker/`, `ingress/`, `svg-renderer/` or
`codemode-sandbox/` passes `redirect: "error"`. The comment in `ingress/scan-login-mcp.ts` stays true until the
date moves past 2026-12-22.
