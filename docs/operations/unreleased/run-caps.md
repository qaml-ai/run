## Run limits

Three failures could keep a run spending after useful work stopped. A model could repeat output inside a tool argument, a stream could hang, or an agent could repeat the same tool calls. camelRun now checks cost and output during streaming, stops idle or overlong turns, and detects identical and alternating tool rounds. Interrupted streams retain billable usage. Missing token counts are estimated.

A model turn can now run past 600 seconds while it produces text, thinking or tool arguments. By default a stream stops after 300 seconds without provider activity or 600 seconds without output. Set `maxTurnDurationSeconds` to enforce a fixed deadline even during output.

The model's output ceiling and the default limit of four identical tool rounds still apply. Both identical and alternating loops require matching results, so polling can continue while progress changes. Additional token and cost limits are optional.

Set account or agent defaults in the console, API, hosted MCP or TypeScript SDK. Override individual limits on a run through the API, MCP, SDK or CLI. See `v2/docs/API_V2.md` and `docs/SKILL.md`.

Config changes: none.
