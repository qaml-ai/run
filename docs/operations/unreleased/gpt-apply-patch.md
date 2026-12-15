### GPT models can patch several files in one call

GPT-5 and newer models on OpenAI and Azure Responses now get `apply_patch` for file edits.
They send V4A patches directly. A failed match leaves every file unchanged. Existing approval
rules for `write`, `edit` and `delete_file` also cover patches. Other models keep using `edit`.
