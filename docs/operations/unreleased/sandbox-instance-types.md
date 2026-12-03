### Sandbox sizes, and VM time at Cloudflare's cost with no margin

Agents can choose a bigger sandbox. VM time is now billed at exactly what Cloudflare charges for the sandbox's size,
with no margin, for every size including the default.

- **Sizes.** `sandbox.instanceType` on `PUT /v2/agents/:key` (and on definitions) picks one of Cloudflare Containers'
  instance types:

  | `instanceType` | vCPU | Memory | Disk | VM time per second |
  | --- | --- | --- | --- | --- |
  | `standard-1` (the default) | 1/2 | 4 GiB | 8 GB | $0.00002056 |
  | `standard-2` | 1 | 6 GiB | 12 GB | $0.00003584 |
  | `standard-3` | 2 | 8 GiB | 16 GB | $0.00006112 |
  | `standard-4` | 4 | 12 GiB | 20 GB | $0.0001114 |

  It goes alone (`sandbox: { instanceType: "standard-3" }`) or with an environment. One environment snapshot serves
  every size. Any other value is a `400 invalid_instance_type`. The upsert response and `GET /v2/agents/:key` always
  report the effective size as `sandbox.instanceType`.
- **When a change applies.** The size is fixed when a VM boots. A change applies at the agent's next command, which
  syncs the running VM's workspace, stops that VM and boots one at the new size. Processes still running in the old VM
  end; a command already running there finishes first. Delegated children run at their parent's size.
- **No silent fallback.** Every hop confirms the size (sandbox policy 7): an agent object, lineage or container still
  on older code is refused with `503 sandbox_policy_unconfirmed`, so a VM never runs at a size other than the one asked
  for. A deployment that cannot choose sizes (a local or self-hosted daemon) accepts the default and answers
  `501 instance_type_unsupported` for any other size.
- **OpenAI Agents API.** `environment.container_size` now sizes the session's VM: `small` runs on `standard-2`, `medium`
  on `standard-3`, and `large` on `standard-4`. `large` has 12 GiB, 4 GiB less than OpenAI's, because 12 GiB is
  Cloudflare's per-instance maximum. An omitted size runs at camelRun's default `standard-1` and is reported as `null`,
  because `standard-1` is none of OpenAI's tiers. The importer carries sizes over. Claude Managed Agents has no size
  field, so it is unchanged. This builds on #1383 (Vercantez), which first applied `container_size`.
- **Price: VM time is cheaper.** It is now vCPU × $0.000020 + GiB of memory × $0.0000025 + GB of disk × $0.00000007 per
  second of command time, from Cloudflare Containers' published rates (pricing page of 2026-11-13). Cloudflare charges
  for CPU only while it is in use. camelRun sees a command's wall time, not its CPU time, so it prices the size's full
  vCPU: at most Cloudflare's cost, never more. **`standard-1` goes from $0.00005 to $0.00002056 per second**
  ($0.18 to $0.074 per hour), 59% less. Boot and idle time stay unbilled. Agent time ($0.05 per running hour) and model
  prices do not change.
- **Receipts.** Run usage adds `vmUsd` (what `vmMs` cost) and `vmMsByInstanceType` (the VM time at each size).

Config changes: new var `CAMELFS_VM_SIZES` (`on` in production, pilot and staging). `CAMELFS_CONTAINER_INSTANCE` is now
the default size and must be `standard-1` to `standard-4`. There are no new container classes, bindings or
migrations: the `durable_object` scheduling policy chooses the instance type each time a container starts.
