### Workspace policy keys escape paths, and read-only checks resolve traversal

Workspace policy keys (`workspaceAccessKey`) now encode `readOnlyPaths` as percent-encoded JSON under a new `rp;`
prefix instead of joining paths with newlines. Paths containing newlines or `|` no longer collide with other path
lists or with the sandbox policy key, so a VM cache entry cannot be shared across different policies. Older keys
(`rop:...`) still decode; older code fails closed on the `rp;` prefix. Read-only write checks now resolve `.` and `..`
the same way workspace paths do, and refuse paths that escape the workspace root.

#### Config changes

No new environment variable, secret or binding.
