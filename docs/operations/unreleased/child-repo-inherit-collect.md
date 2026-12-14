### Child repositories and file collection

New workflow and leader swarm workers inherit the host repository on separate branches at its committed head.
Use `branch: "none"` to opt out. With a shared repository, `delegate`, `wait_agent`, workflow runs and swarms
can copy matching files back with `collect` and optional `collectTo`. Results list the paths in `collected`.
