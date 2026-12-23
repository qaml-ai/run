### Custom sandbox sizes up to 8 vCPU, 24 GiB and 40 GB

Choose a custom workspace size in the console or pass
`{"sandbox":{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}}`
through REST, hosted MCP, the CLI or the SDKs. This example requests the maximum.
It costs $0.0002228 per command second ($0.80208 per hour of commands).
The existing sizes, running VMs and hosted default (`standard-2`) keep their prices and resources.

When a workflow changes models or an eval copies an agent with a sandbox environment,
the new worker now honors the agent's explicit size. It previously fell back to the
deployment default in these cases. Check the selected size before running these jobs.
A larger selection can raise their cost and a smaller one can lower it.

Cloudflare sets the image limit to the chosen disk size, up to 40 GB. Leave room for the workspace.
Run usage groups custom sizes by `custom:<vcpu>:<memoryMib>:<diskMb>`.

Config changes — No new settings. Custom sizes use the existing `CAMELFS_VM_SIZES=on`
and Cloudflare Containers with `durable_object` scheduling. `CAMELFS_CONTAINER_INSTANCE`
still selects a named default.
