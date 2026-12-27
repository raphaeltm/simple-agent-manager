# A person's own machine keeps old Docker images and tools after updates

Found while building `2026-12-26-own-machine-sleep.md`.

## Problem

When SAM pins a new version of the slot image, the inner Docker image, Node.js or the Docker client, the machine
downloads the new one (`packages/vm-agent/internal/machine/runtime.go:prepare`, `container.go:prepareDocker`) and never
deletes the old one. That is up to about 2 GB for each change of an image, a few times a year. Only
`machine uninstall` removes them.

A running slot still mounts the version it started with (`container.go:slotArgs`), so they cannot be deleted right after
the update.

## Acceptance criteria

- [ ] Once no slot container uses an older Node.js or Docker client folder, it is deleted
- [ ] The machine records which image versions it pulled, and removes those that are no longer pinned; an image the owner
      pulled for themselves stays
- [ ] A test covers an update while a slot runs, and the clean-up after that slot ends
