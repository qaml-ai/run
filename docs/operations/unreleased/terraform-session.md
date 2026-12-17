### Terraform sessions

The camelRun provider adds `camelrun_session` for durable v2 agents. Existing `camelrun_agent` resources
and singular data sources are deprecated. Apply the resource moves in `docs/guides/terraform.md` before
the next provider major release. Preserve each schedule's target ID or key to avoid replacement.
