### Workers: a slow workspace container start can be hedged

About a quarter of production workspace boots (the 7 days to 2026-12-04) landed on a container host that had not pulled
the image yet and waited 7-8 s for it. With `CAMELFS_BOOT_HEDGE_MS` set, a container start that has not answered in that
many milliseconds gets a second start under a new VM id, which Cloudflare usually places on another host; whichever is
ready first becomes the workspace, and the other is destroyed once it settles. The VM's abuse admission moves to the
winner. Off unless set.

- `camelfs_vm_boot` logs `hedgeMs` (when the second start began) and `hedgeWon`; the `vm_boot` analytics point carries
  `hedgeMs` in `double17` (always 0 before; it was the warm pool's claim time until 2026-12).
- `camelfs_vm_boot_hedge` and `camelfs_vm_boot_hedge_done` log each hedge and its winner.

#### Config changes

- New var `CAMELFS_BOOT_HEDGE_MS` (unset or `0`: off; values under 500 count as 0). See `v2/config/settings.json` and
  the deploy guide.
