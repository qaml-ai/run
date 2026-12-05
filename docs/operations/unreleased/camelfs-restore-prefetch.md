### Workers and camelfsd: a restored workspace reads fast after its VM restarts

After a workspace VM restarts, its committed files used to come back one request per file, the first time each was
read (about 41 files/s): `import pandas` in a restored venv took about 44 s. The daemon now fetches the committed
files in the background as soon as the workspace mounts, many per request, and moves the directory a command is
reading to the front.

- Bounded at 2 GiB and 10 minutes per boot, and it stops while the container's disk has less than 1 GiB free. A
  command's own reads never wait behind it.
- Fetched files are kept on the container's disk instead of in the daemon's memory.
- Every file is still checked against its content hash before it is used.
- A restored workspace's files now all show the same modification time, 2000-01-01T00:00:00Z, on every VM, instead
  of the time the VM mounted them. Python bytecode compiled after one restore therefore stays valid on later ones;
  before, every new VM recompiled every imported module.

#### Config changes

- New var `CAMELFS_PREFETCH` (`on` by default; `off` turns the background fetch off). See `v2/config/settings.json`
  and the deploy guide.
- The blob gateway gains `POST http://camelfs.internal/objects/batch` (inside the container only). A daemon image
  from before this change does not use it; this daemon falls back to single fetches against an older Worker.
- Needs a new camelfsd image for the prefetch; the Worker side is compatible with older images.
