# Legacy @camelai/run 0.x

This patch maintains the server helpers for apps still using 0.x. The v1 runtime is retired.
The public SDK sources, docs and standalone server tests came from `sdk-v0.23.1`.
The one test that starts the retired runtime is omitted.

From this directory, run `npm ci`, `npm run build`, `npm test` and `npm pack ./sdk`.
Run `npm run test:worker` with the repo's v2 dependencies installed to exercise workerd.
The private build project uses an npm shrinkwrap so unrelated Sprite jobs don't install it.

Two type imports in `shared/client-protocol.ts` pulled backend files into the 0.23.1 tarball.
TypeScript resolves them against the pinned npm package. The build copies only the unexported
`dist/src` and `dist/shared/apply-scope.*` files from it. All client entry points build from source.

`serveTools` responds with JSON on verification failures. Callers using the lower-level helpers
can catch `RuntimeTokenError` and return `error.toResponse()` to get the same 401 or retryable 503.
The helpers still reject on failure so a failed check never returns an identity.

Only the tag `sdk-v0.23.2` on a commit already on main selects the legacy job in
`publish-sdk.yml`. It publishes only `@camelai/run` with the `legacy-v1` dist-tag.
