# Rotatable vault sealing key

The vault accepts two sealing keys during rotation. The admin job re-seals stored credentials in bounded batches and reports key fingerprints and counts. A parked MCP checkpoint that still needs the old key is reported as a failure and can keep rotation from completing.

## Config changes

`VAULT_SECRET_NEXT` and `VAULT_SEAL_KEY` are optional on the API, tenant and camelFS Workers. The API Worker also accepts `AGENTCORE_KEY_ID_SECRET` to sign new AgentCore access-key ids independently of vault key rotation.
