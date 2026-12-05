### Workers: fewer SQL statements per agent run

An agent schedules its next alarm several times per run, and each time read seven sources and the run watch's queue
with up to ten SQL statements. It now reads them with one statement each, and skips the queue read while the run's
engine is active. A follow-up run runs about 161 SQL statements instead of 193 (a new agent's first run 293 instead of
333). Run behaviour is unchanged.

#### Config changes

None.
