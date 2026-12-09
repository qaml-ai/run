### v2: GitHub repository tokens are substituted only in the Authorization header

Security fix for Claude Managed Agents `github_repository` resources. The egress gateway used to put the token in
place of its placeholder in any request header to `github.com` or `api.github.com`. GitHub echoes some headers back
in its responses: api.github.com repeats an invalid `X-GitHub-Api-Version` in its 400 body. So code in the sandbox
could read the real token with one request. Now the token is substituted only in `Authorization` (as is, e.g.
`token …`/`Bearer …`, and inside git's `Basic`). Other headers keep the placeholder. git, gh, curl and GitHub SDKs
are unaffected. No config changes. Details: `v2/docs/CAMELFS_SECURITY.md` (GitHub repository tokens).
