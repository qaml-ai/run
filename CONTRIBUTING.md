# Contributing

Thanks for helping improve camelRun.

## Contributor License Agreement

Before we can merge your first pull request, you need to sign our
[Contributor License Agreement](CLA.md). The CLA check on your pull request tells you how:
comment the sentence it asks for, once. It covers all your future contributions too.

The CLA lets us offer camelRun under the MIT License.
You keep the copyright in your work.

## Licenses

See [License](README.md#license) in the README: the whole project is MIT, including the
runtime, the SDKs (`v2/sdk/`, `v2/sdk-python/`), the CLI (`packages/cli/`) and `plugins/`.
Contributions are released under the MIT License.

Only add production dependencies under permissive licenses (MIT, Apache-2.0, BSD, ISC and
similar). Copyleft licenses such as GPL, AGPL, SSPL or BUSL can't be used.

## API & MCP Parity

New public `/v2` REST routes ship with hosted MCP tools (and every user-facing web console action uses a public `/v2`
REST route rather than a console-only endpoint).

- Map every route in `v2/worker/src/mcp-parity.ts` (`MCP_ROUTE_PARITY` and `CONSOLE_ACTION_PARITY`) and lower any
  ratchet bucket in `MCP_ALLOWLIST_RATCHET` / `CONSOLE_ALLOWLIST_RATCHET` when closing an existing gap.
- `v2/tests/mcp-parity.test.ts` fails on unmapped routes, missing hosted MCP tools or `/action` enum values,
  console-only calls, stale allowlist entries, or stale ratchet caps.
- Keep `v2/worker/src/mcp-parity.ts` out of runtime Worker imports so it adds 0 bytes to the production bundle.
