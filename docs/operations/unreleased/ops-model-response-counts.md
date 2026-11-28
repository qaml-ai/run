The ops usage charts count each model response in an agent or stateless run,
including intermediate tool-call responses. Images, voice and
compactions no longer increase model-response counts. Billing amounts and
settlement keys are unchanged. This addresses V2-OPS-3 in
`v2/docs/OPS_V1_HISTORY.md`.

Previously settled v2 usage retains its old counts. The change does not rewrite
production history.
