### Long runs keep counting towards the concurrency limit

A run's concurrency lease used to expire after ten minutes no matter what, so a long run (a build
or a test suite in `bash`, a long tool loop) stopped counting towards the tenant's concurrency
limit and the ops busy count exactly while it was the expensive one. The lease is now renewed
while the run works: on each model response, and before a `bash` command for at least that
command's own timeout. Admitted runs are never refused on renewal; the limit applies to new runs.
