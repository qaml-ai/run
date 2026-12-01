### v2: the model is told only about tools it has; facade system prompts go out as written

Every agent's system prompt carried pi's `codemode` section whenever the codemode sandbox was bound (production),
whether or not the agent had the `codemode` tool. With no tools at all it still read "Tools scripts can call
(`await tools.<name>(args)`)" followed by the `browser`, `coding` ("run bash commands in the workspace"), `delegate`,
`repo` and `skills` namespaces; with custom tools it also listed their code-mode declarations. Models answered with
made-up `await tools.coding({cmd: ...})` calls (the OpenAI Agents facade benchmark, 2026-12-01). The section now
renders only when the request offers the `codemode` tool, and names only the namespaces that have a tool a script can
call. Native agents with `codemode` see the same list minus namespaces of tools they do not have.

The agents behind the Managed Agents (`cma_*`) and OpenAI Agents (`oai_*`) facades now get their `system` /
`instructions` verbatim, as Anthropic and OpenAI send it, instead of wrapped in `<instructions>…</instructions>`.
Native agents keep the tagged section. An existing conversation picks up both changes on its next request as one
system-prompt update.
