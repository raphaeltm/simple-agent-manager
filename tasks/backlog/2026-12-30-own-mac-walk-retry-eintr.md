# Own Mac walk: retry an interrupted system call before counting a folder as one it cannot look into

## Problem

On 2026-12-30 01:38Z (staging2 test Mac, build 36144eb2b) the list of folders open to everybody
stopped with "could not look into 1 folders, such as
/System/Volumes/Data/Users/m1/Library/Group Containers/group.com.apple.FileProvider.DomainCaching:
interrupted system call". The released number waited for the next list, 10 minutes later, instead
of coming back after the walk.

The walk opens and stats entries with raw `unix.Openat` and `unix.Fstatat`
(`packages/vm-agent/internal/machine/accounts_sweep.go`, `accounts_sweep_deep.go`,
`accounts_sweep_taken.go`, `accounts_sweep_darwin.go`, `accounts_sweep_remove.go`). Unlike the `os`
package, these do not retry `EINTR`, so one interrupted call marks the folder as blind
(`sweepWalk.blind`) and the whole pass keeps its numbers waiting. FileProvider-managed folders are a
likely source.

The failure is in the safe direction (a number waits; nothing is handed out), so it only costs time.

## Acceptance criteria

- [ ] Each raw `Openat`/`Fstatat`/directory read in the walk and the list retries `EINTR` a bounded
      number of times (configurable default, e.g. 3) before the folder counts as blind.
- [ ] A test injects `EINTR` once (the seam `openEntryAt` exists for removal) and asserts the walk
      completes; a control injects it on every try and asserts the folder is still blind.
- [ ] Measure on the test Mac whether the FileProvider folder returns `EINTR` repeatedly; if it
      does, record how the walk should treat it.
