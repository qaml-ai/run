### Codemode bulk file work fails one script instead of crash-looping the run

A script that downloaded many files and wrote each body as a nested tool
argument could exhaust the Worker isolate. Recovery copied that state, and
three failed wakes stopped the run with `recovery_crash_loop`. Large fetch
and file payloads now stay out of the replay journal, nested arguments are
capped for the script, and a leftover oversized journal is refused without
replaying it. The script returns a size error so the next turn can write
fewer files or use `fs.writeFile`.
