### Workers and camelfsd: large files in a restored workspace answer their first read in under a second

After a workspace VM restarts, the first read of a large committed file (a model, a dataset, a binary) used to wait
until the whole file had been downloaded, up to 512 MiB: `head -c 4096` of a 200 MB file took about 13 s in
production. The daemon now reads files of 16 MiB or more in 8 MiB pieces. A read waits only for the pieces it covers,
the next pieces follow in the background, and the background fetch after a restore fills in the rest several pieces
at a time.

- Every piece is checked against a hash list the Worker records for the file. The Worker writes that list only after
  it has verified the whole file against its content hash. Once all pieces are there, the whole file is checked
  against its content hash again.
- A file stored before this change has no hash list, so its first read after the deploy downloads it whole, as before.
  That read records the list, and later restores read the file in pieces.
- Writing to a file that has been only partly read first completes and verifies it.
- A large file no longer fails to read when its download takes longer than the daemon's 30 s request timeout: each
  piece is a request of its own.

#### Config changes

- No new settings. R2 gains small `chunks/v1/<hash>` objects next to large `objects/<hash>` blobs. They are
  content-addressed, never change, and are safe to delete together with their object.
- The blob gateway (inside the container only) gains `GET http://camelfs.internal/objects/<hash>/chunks` and `Range`
  reads of `GET .../objects/<hash>`. A daemon image from before this change does not use them. This daemon falls back
  to whole-file reads against an older Worker, which answers 404 for the hash list.
- Needs a new camelfsd image for the ranged reads. The Worker side is compatible with older images.
