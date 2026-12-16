### GPT models can patch several files in one call

GPT-5 and newer models on OpenAI and Azure Responses now get `apply_patch` for file edits.
They send V4A patches directly. A failed match leaves every file unchanged. Existing approval
rules for `write`, `edit` and `delete_file` also cover patches. Other models keep using `edit`.
Invalid patch paths now show valid relative and absolute examples. For scratch files under `/tmp`, the error suggests `write` or bash.
Codemode accepts both `tools.apply_patch(patch)` and `tools.apply_patch({ patch })`.
If a patch targets the same file twice, the error suggests one update or separate patches.
