### Forms and your own sign-ins in the console

When an MCP server asks for something mid-run, you can now answer it on the session's page in the console. A form shows
its fields to fill in, and a sign-in on a run you started shows the site it goes to and opens in a new tab. Either can
be declined, and the usual five seconds of Undo apply.

A sign-in on anyone else's run stays theirs to finish: the console says who needs to sign in and where, and never shows
the page's address, in the session or in the lists. A form with fields the console can't draw exactly as asked is still
answered through the API. `docs/guides/human-input.md` has the details.

No API changes.
