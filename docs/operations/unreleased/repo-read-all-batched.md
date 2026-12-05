### Workers: `GET /v2/repos/:id/read-all` is about ten times cheaper

Downloading a whole repository (`GET /v2/repos/:id/read-all`) read each file with its own call into the repository's
storage object, which resolved the commit and parsed its tree again for every file. It now reads up to 100 files per
call, resolving the commit and tree once. A 300-file repository took 350 ms and 363 ms of CPU locally; it now takes
40 ms and 37 ms. The answer is unchanged. In production this route was the largest single CPU cost of the API Worker.

#### Config changes

None.
