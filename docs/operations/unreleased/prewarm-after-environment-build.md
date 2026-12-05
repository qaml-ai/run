### Workers: a bash agent's VM boots as soon as its sandbox environment is built

A workspace prewarm (see `workspace-prewarm.md`) used to be skipped while the agent's sandbox environment was still
building. The first command then waited for the build and booted the VM from the new snapshot itself. On production on
2026-12-04 that boot took 5.5-8.5 s for a `units` environment. A prewarm now waits for a pending build as long as a
command would (10 minutes) and boots the VM the moment the snapshot exists, while the session's first model call
runs. A command that arrives meanwhile waits for that prewarm and reuses its VM, so nothing boots twice.

- The gating of prewarms is unchanged: bash agents only, VM credits, prewarms that get used, and the usual admission.
- A failed build is still the command's to report. The prewarm logs `camelfs_vm_prewarm_skipped` with the reason.
- `camelfs_vm_prewarm` has `envWaitMs` when it waited for a build.

#### Config changes

None.
