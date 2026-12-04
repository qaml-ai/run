### Managed Agents: `description: null` clears a memory store's description

`POST /anthropic/v1/memory_stores/:id` with `description: null` now clears the description (it reads back as `""`,
like an empty string). It was ignored, so Anthropic's Terraform provider, which sends `null` when the description is
removed from the configuration, planned the same change on every run.
