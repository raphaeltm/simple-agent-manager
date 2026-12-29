# Leftover-agent cleanup without a privileged exec of the container's tools

## Problem

When the VM agent restarts and brings remembered chats back (PR #3351), it first ends coding-agent
processes that the previous agent left running in the devcontainer, so no chat ends up with two
coding agents. To find them it runs a shell script (`sh`, `tr`) inside the container through a privileged
`docker exec` (`containerPreviousAgentsScript`, `acp.EndPreviousContainerAgents`). Those are the container's own binaries, which the workspace's code can replace, and
the exec runs with more privilege than the work needs.

## Context

Found by the security review of #3351's final diff (LOW2, 2026-12-29), and deferred: it does not
weaken a guarantee #3351 makes. Today the workspace's user already runs code in the container, and
the cleanup only reads process environments and sends signals there.

## Acceptance Criteria

- [ ] The cleanup reads the processes' identity from the host (for example `/proc/<pid>/environ` of
      the container's processes, found through the container's PID namespace), with no exec of the
      container's binaries.
- [ ] Alternatively, if an exec is still needed, it is not privileged and does not depend on the
      container's `sh` or `tr`.
- [ ] It still runs only for workspaces an earlier agent left behind (`runtime.PreviousAgents`, `endPreviousAgents`).
- [ ] Tests: a container whose `sh` is replaced does not change what is ended, and a process of
      another chat or another workspace is never ended.
