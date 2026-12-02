### Definition reads hide header values

`GET /v2/definitions`, `GET /v2/definitions/:slug` and the `PUT /v2/definitions/:slug` echo no longer return MCP
server and webhook tool header values (V2-L10). Each value reads as `***`, and credential-looking URL parts and
secret-named fields are masked, as agent reads and the hosted MCP server already did. A client that needs a value
must keep its own copy; the API no longer gives it back.

Read, edit, write keeps working. A `***` sent back in a `PUT` keeps the saved value for the server or tool of the
same name while its URL stays on the same host, and an unchanged masked URL keeps the saved URL. `?secretsFrom=<slug>`
takes saved values from another definition, for a copy under a new name. A `***` with nothing behind it (a new or
renamed item, a new host, a name used twice) is refused with `400 redacted_value_unmatched` and nothing is saved, so a
placeholder is never stored as a credential and a saved one is never sent to another host. The hosted MCP
`upsert_definition` tool keeps saved values the same way.

A definition that already holds a literal `***` (written back from an earlier redacted read, for example through the
hosted MCP server) is refused the same way until that value is set again. The error names the server or tool and the
header.

In the console, a definition's saved header values show as hidden. Leaving one empty keeps it, and typing replaces
it. Duplicate keeps the original's values. Renaming a server or a header, or moving a server to another host, asks for
its values again before saving.
