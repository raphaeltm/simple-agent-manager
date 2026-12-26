# A clone cut off by the death of the VM agent is taken for a finished one

Found in the reviews of PR #3272 (2026-12-26). Older than that PR, but a clone without old file contents
downloads files in a second step, so the window is longer.

## Problem

`ensureRepositoryReady` (`packages/vm-agent/internal/bootstrap/bootstrap.go`) skips the clone when `.git`
exists. It clears the directory when the clone returns an error, but not when the agent process or the VM
dies. A reviewer killed `git clone` during the checkout: `.git` stayed, the next call skipped the clone
without an error, and every file showed as deleted.

**Not checked:** which paths run the bootstrap again in the same directory after an agent death.

## Acceptance criteria

- [ ] Trace what runs the bootstrap again after an agent restart or a VM reboot
- [ ] An unfinished clone is recognised and replaced, and a finished one with work in it is never cleared
- [ ] A test kills the clone during the checkout and starts the bootstrap again
