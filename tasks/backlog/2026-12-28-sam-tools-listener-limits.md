# SAM tools listeners on own machines: connection limits and rotation budget

## Problem

The machine service (root, shared by every workspace of an own Linux machine) runs one SAM tools
listener per chat inside each workspace's network (`packages/vm-agent/internal/machine/sam_tools.go`,
`internal/samtools/proxy.go`). The listener has a read-header timeout but no cap on concurrent
connections, so code in one workspace can hold many connections open and use file descriptors in the
shared service. Separately, `rotateSamTools` exchanges a restarted workspace's tokens one chat at a
time inside one 20-second budget, so one slow exchange can leave later chats with a retired token until
the next restart.

## Context

Found by the security and Go reviews of PR #3336 (own Linux slice of idea 01MAXAHEFM7GTP8V7VBYKQZ26A),
rated LOW. Request bodies are streamed, not buffered, so memory is not the concern.

## Acceptance criteria

- [ ] Each listener caps concurrent connections (configurable default), with a test that the cap holds
      and that other workspaces' listeners keep answering
- [ ] Restart rotation exchanges chats concurrently (bounded) or gives each chat its own budget, with a
      test where one chat's exchange hangs and the others are still rotated
