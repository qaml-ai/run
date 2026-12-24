### Codemode can read large JSON responses

Calling `response.json()` or `response.text()` after `fetch()` could fail
the whole run with a storage error. Codemode now decodes the downloaded
bytes inside the script. The 15 MiB download limit is unchanged.
