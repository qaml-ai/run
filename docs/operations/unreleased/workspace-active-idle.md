### Workers: a funded account's workspace stays up five minutes after its last command

A workspace that ran a command now stops 300 seconds after its last command (it was 60) for accounts whose VM time no
new-account quota or anomaly check counts: funded, staff and operator accounts. Their next run within five minutes
finds the workspace running, so its first bash command takes about a second instead of waiting for a boot. New and
unfunded accounts keep 60 seconds, because their idle workspace time counts toward their daily VM minutes; those quotas
are unchanged. Tenants are still billed only for the time their commands run.

#### Config changes

- New var `CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S` (`300` by default, at most `540`). See `v2/config/settings.json` and the
  deploy guide.
- `TenantDO.admitAbuseVm` answers `{ vmTimeCounted }`; a lineage that gets no answer (a TenantDO from before this
  release) keeps the short timeout.
