### Custom tools can use web and workflow tool names

Agents with a custom tool named `web_fetch` or another web or workflow tool used to fail before the first model call.
Existing agents now use the custom tool without a configuration change. When the native tool list repeats a name,
the first declaration wins. Workflow steps also use the custom handler when a coding tool shares its name.
