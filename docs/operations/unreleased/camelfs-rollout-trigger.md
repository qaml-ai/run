### Deploys: camelfsd's tests and docs no longer roll out the workspace image

Every new image digest makes Cloudflare's container hosts cold: on the pilot the first boots after a rollout took up
to 9-13 s, even when only the daemon's layer was new. The deploy now rolls out the camelFS image only for changes that
reach it, not for `_test.go` files, `testdata/`, Markdown or `v2/camelfsd/scripts/`. The trial base image
(`Dockerfile.cf-base` and its publish workflow) is removed; `Dockerfile.cf-container` stays self-contained.

#### Config changes

None.
