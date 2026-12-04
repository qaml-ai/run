### Workers: the camelFS image is built on a pinned base, so a deploy changes only the daemon's layer

`v2/camelfsd/Dockerfile.cf-container` is now `FROM ghcr.io/qaml-ai/camelfs-base@sha256:…` (`Dockerfile.cf-base`,
published by `.github/workflows/camelfs-base.yml`) plus the daemon. Each deploy used to rebuild the ~600 MB system layer
with a new digest, so every image rollout sent Cloudflare's container hosts back to a full pull (7-8 s, and up to 72 s,
before a first command). Now only the daemon's few-MB layer changes. The deploy also stops rolling out the image for
changes that do not reach it (camelfsd tests, test data, docs, `Dockerfile.cf-base`, `v2/camelfsd/scripts/`).

- Self-hosted deployments build `Dockerfile.cf-container` as before; the base is a public GHCR image.
- To change the base: edit `Dockerfile.cf-base`, run the `camelFS base image` workflow, and pin the digest it prints.

#### Config changes

None.
