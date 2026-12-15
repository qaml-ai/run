**Save**, **Test**, **Go live** and **Apply** are separate in the console, public API and hosted MCP.
For suggested evals, **Accept** adds a case to the default set in one click. **Test** runs that set separately.
Eval sets, improvements and experiments show Draft, Tested, Live or Applied. Test uses separate workers
or recorded turns. Prompt cases can call live tools. Stop ends new live assignments. Undo restores
the previous settings if nobody has edited the target since Apply.

API and MCP clients must now send the reviewed `confirmation` as `confirm` for Go live, Apply and
Undo, including the older experiment actions `start` and `promote`. See `v2/docs/API_V2.md`.
