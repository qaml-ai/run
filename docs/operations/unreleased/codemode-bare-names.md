### Bare tool names in codemode

When only `camel__read_skill` ends in `__read_skill`, you can call it as
`tools.read_skill(args)`. Exact names and existing shortcuts take priority.
If several tools match, the error lists their full names and `"read_skill" in tools` returns false.
