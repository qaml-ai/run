### Bigger default sandbox, selectable sizes, and VM time at Cloudflare's cost

Sandboxes are bigger by default. VM time is now billed at exactly what Cloudflare charges for the sandbox's size, with
no margin, at every size.

- **New default.** Every sandbox that names no size, existing agents included, now runs on `standard-2`: 1 vCPU,
  6 GiB of memory and 12 GB of disk. Before, sandboxes ran on `standard-1`: 1/2 vCPU, 4 GiB and 8 GB. On the pilot,
  an `npm ci` plus test run and a 3 GB pandas job each finished about 1.85x faster on `standard-2`, at about the same
  cost per job.
- **Sizes.** `sandbox.instanceType` on `PUT /v2/agents/:key` (and on definitions) picks one of Cloudflare Containers'
  instance types:

  | `instanceType` | vCPU | Memory | Disk | VM time per second | per hour |
  | --- | --- | --- | --- | --- | --- |
  | `standard-1` (cheaper) | 1/2 | 4 GiB | 8 GB | $0.00002056 | $0.074 |
  | `standard-2` (the default) | 1 | 6 GiB | 12 GB | $0.00003584 | $0.129 |
  | `standard-3` | 2 | 8 GiB | 16 GB | $0.00006112 | $0.220 |
  | `standard-4` | 4 | 12 GiB | 20 GB | $0.0001114 | $0.401 |

  A size can be set alone (`sandbox: { instanceType: "standard-1" }`) or with an environment, and one environment
  snapshot serves every size. The native API also supports custom sizes (see `sandbox-custom-sizes.md`). Any other value is a `400 invalid_instance_type`. The upsert response and
  `GET /v2/agents/:key` always report the effective size as `sandbox.instanceType`. To keep the old size, set
  `standard-1`.
- **When a change applies.** The size is fixed when a VM boots. The next command after a change, or after this
  release's change of default, syncs the running VM's workspace, stops that VM and boots one at the new size.
  Processes still running in the old VM end; a command already running there finishes first. Delegated children run
  at their parent's size.
- **No silent fallback.** Each hop confirms a size that is not the default (sandbox policy 7). An agent object,
  lineage or container still on older code is refused with `503 sandbox_policy_unconfirmed`. The lineage records and
  reports the size every VM really runs at, and that is the size VM time is billed at. A deployment that cannot
  choose sizes, such as a self-hosted daemon, runs only the size its `CAMELFS_CONTAINER_INSTANCE` declares
  (`standard-1` in the self-host configs) and answers `501 instance_type_unsupported` for any other.
- **OpenAI Agents API.** `environment.container_size` now sizes the session's VM:
  - `small` runs on `standard-2`, `medium` on `standard-3`, and `large` on `standard-4`.
  - `small` stays on `standard-2` because OpenAI's `small` promises a full vCPU and `standard-1` has half of one.
  - `large` has 12 GiB, 4 GiB less than OpenAI's, to keep its existing price. Use a custom size on the native API for more memory.
  - An omitted size runs at camelRun's default `standard-2` and is reported as `null`, because OpenAI's default is
    `medium`.
  - The importer carries sizes over.
  - Claude Managed Agents has no size field, so it is unchanged.
  - This builds on #1383 (Vercantez), which first applied `container_size`.
- **Price: VM time is billed at cost.** It is now vCPU × $0.000020 + GiB of memory × $0.0000025 + GB of disk ×
  $0.00000007 per second of command time, from Cloudflare Containers' published rates (pricing page of 2026-11-13).
  Cloudflare charges for CPU only while it is in use. camelRun sees a command's wall time, not its CPU time, so it
  prices the size's full vCPU: at most Cloudflare's cost, never more. **The default goes from $0.18 an hour (on
  `standard-1`) to $0.129 an hour (on the bigger `standard-2`)**: $0.00005 to $0.00003584 per second, 28% less.
  `standard-1` itself is now $0.074 an hour, 59% less than before. Boot and idle time stay unbilled. Agent time ($0.05
  per running hour) and model prices do not change.
- **Receipts.** Run usage adds `vmUsd` (what `vmMs` cost) and `vmMsByInstanceType` (the VM time at each size).

Config changes:
- New var `CAMELFS_VM_SIZES`: `on` in production, pilot and staging.
- `CAMELFS_CONTAINER_INSTANCE` is now the default size, one of `standard-1` to `standard-4`. It is `standard-2` in
  production, pilot and staging, and also when unset. The self-host configs keep `standard-1`.
- There are no new container classes, bindings or migrations: the `durable_object` scheduling policy chooses the
  instance type each time a container starts.
