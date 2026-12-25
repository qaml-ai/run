# Pi schema union errors (V2-L100)

`pi-schema.tgz` is the npm distribution of `@earendil-works/pi-schema@1.10.0`
with `union-errors.patch` applied to `dist/explain.js`. The patch only changes
diagnostics after a failed union. The package retains its original version
so Pi's exact dependencies share this copy. The archive includes the
[upstream MIT license](https://github.com/earendil-works/pi/blob/v1.10.0/LICENSE)
and the published third-party notices.

To reproduce the archive on Linux, run from `v2/vendor/pi-schema`:

```sh
tmp=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$tmp" @earendil-works/pi-schema@1.10.0
bash repack.sh "$tmp/earendil-works-pi-schema-1.10.0.tgz"
git diff --exit-code -- pi-schema.tgz
```

The original npm tarball has SHA-512 integrity
`sha512-G3moKAoiX9rrv6OXdT4JFyOuzJB7rqbqWE2iYFS+gu0brg+vttdL3iitEoTqztcmPBVMHwtmCSt0fDE1f7WCBQ==`.

When bumping Pi, try the registry dependency first and run
`tests/tool-argument-unions.test.ts`. Remove this directory if upstream
covers the cases. Otherwise refresh the license and integrity above, rebase
the patch against the new dist, and repack. Refresh the local tarball's
version and SHA-512 in `v2/package-lock.json` on every change. CI keys its
installed modules on the manifest and lockfile. Run `npm ci` in `v2` and
check `npm ls @earendil-works/pi-schema` for a single deduplicated version.
