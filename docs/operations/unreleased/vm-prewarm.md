# The first bash command no longer waits for the workspace to boot

When a run starts on an agent with the `bash` builtin, camelRun now boots its workspace VM while the model reads the prompt, so the first command runs on a warm shell instead of waiting 2 to 15 seconds for a container to start. It happens at most once per idle period and never for agents without `bash`. Booting is not billed: VM time is still billed only for the commands that run.
