# Own Mac walk: narrow when a guarded file is left out, and drop stale results

## Problem

1. The walk leaves out a file macOS keeps from root (EPERM) with no other name, in a folder that
   passes the walk's protection check (`refused` in
   `packages/vm-agent/internal/machine/accounts_sweep_remove.go`). The conditions it checks should
   be tighter and checked against the folder the walk holds open.
2. A walk under way can record a result for a number that has left the walk since
   (`settlePass` in `accounts_sweeper.go`). It cannot free a number, but a number put back in use
   can see one stale failed try.

## Context

Found in the round-5 review of #3371 (29 Dec 2026), deferred as LOW. The detail is on the project's
private review idea. First check on a test Mac whether macOS returns EPERM to root for a file a
chat's own user can place; if it does, item 1 becomes urgent.

## Acceptance criteria

- [ ] The live check above is done and recorded
- [ ] `refused` checks the folder through the descriptor the walk holds, the file's owner against
      the folder's, and treats an access list as not closed; a test for each
- [ ] `settlePass` records nothing for a number no longer in the walk; a test
