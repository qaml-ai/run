### Bash workspace changes survive a failed commit, and bash recovers from a container restart

camelFS commits the files a `bash` command changed only after they are durable: the workspace
daemon no longer forgets a change set when it hands it over, it forgets it when the Worker
confirms the commit. Change sets of any size are streamed in bounded chunks (a command that
creates thousands of files commits whole), and a commit that still fails is reported on the
command's stderr instead of silently dropping the files; the next command commits them.

A `bash` command that runs longer than the workspace idle timeout (60 s) is no longer killed
by the idle reaper or by lease expiry: the workspace is only reaped when no command is running,
and that holds across Worker restarts. A command's `timeout` can be up to 1170 seconds. When the workspace container restarts underneath an agent, the next
`bash` call boots a fresh shell from the last committed state instead of failing with
`vm session not found` until the agent gives up. Admins can list a lineage's workspace VMs
and states at `GET /v2/internal/camelfs/lineages/{lineage}/vms`.
