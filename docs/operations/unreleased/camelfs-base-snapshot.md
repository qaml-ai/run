### Workers: workspace containers can boot from a snapshot of Cloudflare's stock image (`CAMELFS_BASE=snapshot`)

The first boot of a workspace container on a host that has not pulled our 709 MB image took 13-17 s at its slowest
(and timed out now and then). With `CAMELFS_BASE=snapshot` it boots from a container snapshot of Cloudflare's stock
`cloudflare/debian-trixie` image, which every host already has, with our daemon and the image's tools installed: in the
pilot, p90 6.3-6.8 s on hosts that had not seen it and 0.4-3.8 s on hosts that had (the image: 7.0-9.1 s on hosts
that had it). Some starts take the platform 13-51 s on a host that has not seen the snapshot (the image's took up to
32 s), so every container start, image or snapshot, now gets 120 s to answer instead of 30. The default stays
`image`; see `v2/docs/COLD_BOOT.md`. A failed boot now writes a `vm_boot` point too (`blob5 = 'failed'`), and every
`vm_boot` point names what the container started from (`blob6`).

- One base per deployment, built by a Workflow (`CAMELFS_BASE_WORKFLOW`) from artifacts the deploy publishes to a
  bucket only it writes (`CAMELFS_BASE_BUCKET`); their digests are compiled into the Worker and checked again in the
  container. An hourly canary restores it and rebuilds it (then the environments built on it) when Cloudflare's image
  update or the 30-day expiry breaks it. Boots that meet a base being built wait up to 2 minutes, then answer
  `503 sandbox_base_rebuilding`; nothing boots another image instead.
- Environments (`sandbox`) are built on the base (`CAMELFS_ENV_WORKFLOW`).
- The tools are pinned: Debian packages at one snapshot.debian.org timestamp and Node.js 24.23.0, the same package set
  and versions as the image.
- Turning it on needs the bucket, the two Workflow bindings, a cron trigger and publishing the artifacts before the
  deploy: [Base snapshot](deploy-your-own-cloudflare.md#base-snapshot). `CAMELFS_BASE=image` switches back.
