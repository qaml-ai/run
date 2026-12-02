### OpenAI Agents API: `container_size` sizes the session's VM

An `openai_hosted` environment's `container_size` is applied now, not only recorded. Each session VM starts at its size
as a Cloudflare custom instance: `small` is 1 vCPU and 1 GiB, `medium` is 2 vCPU and 4 GiB, and `large` is 4 vCPU and
12 GiB. OpenAI's `large` has 16 GB, but 12 GiB is Cloudflare's per-instance maximum. An omitted size is `medium`,
OpenAI's default; before this change every session ran on `standard-1` (1/2 vCPU, 4 GiB).

Native `/v2` agents take the same sizes as `vmSize`. The size is a confirmed sandbox policy, so a VM is never started at
another size, and a sized VM never takes a warm-pool container. VM time is billed at one rate for every size.
Deployments turn sizes on with `CAMELFS_VM_SIZES=on` (Cloudflare Containers only). Elsewhere an explicit size is
refused: `400` on the facade, `501 vm_size_unsupported` on `/v2`. The importer carries sizes over.
Details: `v2/docs/compat/openai-agents.md` (Container size).
