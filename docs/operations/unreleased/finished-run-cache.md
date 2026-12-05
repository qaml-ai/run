### Workers: polling a finished run is a little cheaper

`GET /v2/agents/:key/runs/:id` on a run that has ended is now answered from the agent's memory while the run is
unchanged (any change to the run, a late usage update included, is read at once). Locally a poll of a finished run
with a 20 KB answer took 7.0-7.4 ms of CPU instead of 8.0-8.2 ms. Waiting on a run with `wait: true` or the event
stream remains cheaper than polling.

#### Config changes

None.
