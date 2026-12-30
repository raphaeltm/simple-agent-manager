# One 503 from the Git host ends a new Instant chat

## Problem

A new Instant chat fails for good when the Git host answers a single request of its clone with 503.
`cloneStandaloneRepository` runs `git clone` once
(`packages/vm-agent/internal/server/standalone_workspace.go`), and the chat ends with
"standalone git clone failed: ... HTTP 503". The failed chat's container keeps its slot for a while:
starting again within 40 s was refused with "Maximum number of running container instances exceeded".

## Context

Seen twice on staging2 on 2026-12-29 (11:06Z and 11:10Z), each time in one of three chats started at
the same moment on the same Cloudflare Artifacts repository. The 503 came about 35 s after the start.
SAM's own logs show no failed request, so it is the Git host's answer. More than 30 starts of the
same kind earlier that day did not meet it.

Related: `2026-11-16-instant-artifacts-new-project-clone-race.md` (no token yet) and
`2026-11-03-instant-standalone-clone-terminated.md` (clone killed).

## Acceptance criteria

- [ ] A clone that fails with a temporary answer of the Git host (5xx, connection lost) is tried
      again within the create request's own limit. A refused credential or a missing branch is not.
- [ ] A half-written directory of the failed try does not break the next one.
- [ ] A chat that failed to start gives its container slot back at once.
- [ ] Tests use a real Git server that answers 503 once.
