## Bash suggests a Python virtual environment

Debian protects system Python under PEP 668. When a bash command fails with pip's
`externally-managed-environment` error on stderr, the tool now appends a short
venv example. The command and its exit status stay unchanged.
