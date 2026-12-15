## Run limits

Three failures could keep a run spending after useful work stopped. A model could repeat output inside a tool argument, a stream could hang, or an agent could repeat the same tool calls. camelRun now checks cost and output during streaming, stops idle or overlong turns, and detects identical and alternating tool rounds. Interrupted streams retain billable usage. Missing token counts are estimated.

Defaults are 300 seconds idle, 600 seconds per model stream and four identical tool rounds. Both identical and alternating loops require matching results, so polling can continue while progress changes. There is no default output token cap, dollar cap or additional per-turn token cap.

Set account or agent defaults in the console, API, hosted MCP or TypeScript SDK. Override individual limits on a run through the API, MCP, SDK or CLI. See `v2/docs/API_V2.md` and `docs/SKILL.md`.

Config changes: none.
