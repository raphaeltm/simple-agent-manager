# Own Mac: SAM tools guard tolerates refused owner test connections under loopback load

## Closed on 1 January 2027

Merged as #3356 (https://github.com/raphaeltm/simple-agent-manager/pull/3356). **Not recorded as done:** the live check under load still
open below. The rented test Mac was deleted on 31 December 2026, so it was closed without it.
The owner confirmed closing it.

Idea: 01MAZFP9YSCQWFP2CA6SAW17MQ. Coordinator: task 01MAT689Y04HJPDHQ1PPS3RB9H (part 1 approved as its own
draft PR; part 2, skipping stopped slots, left as a follow-up on the idea).

## Problem

On an own Mac the machine service checks its packet filter every 15 s (`GuardSamTools`,
`guardFilter`, now in `packages/vm-agent/internal/machine/accounts_sam_tools_guard.go`). One part is a test
connection as user 6202 to a guard port, which must succeed. One refusal failed the whole check, and
`slotManager.guardSamTools` then closed every chat's SAM tools listeners until a later check passed.

Measured on a Mac (PR #3341 live run, 2026-12-28): under a heavy load of loopback connections the
owner's test connection was refused 3 of 6 times (6 of 6 connected when idle), and the guard closed
every chat's listeners for about 10 s per failed check. Why the filter refuses
those connections is not established.

Condition: the rules that keep each block to its account are not in force. Signal before: one owner
connection. They diverge under load: the owner is refused while the rules are in force. A refused
owner connection means the filter refuses more, never less.

## Research

- `guardFilter` is used only by `accountLauncher` (Mac). `containerLauncher.GuardSamTools` returns
  nil, so own Linux and rented VMs are unaffected.
- The outsider half (user 6203 must be refused) is what proves the rules; the owner half proves the
  test can run at all.
- Check bound: `samToolsGuardTimeout` 10 s.

## Checklist

- [x] Owner connection tried again while refused, for up to `samToolsOwnerRetryWindow` (3 s, pause
      100 ms), bounded by the check's own deadline; a test that cannot run fails at once.
- [x] Outsider connection: tried once, or 3 times (every one must be refused) when the owner needed
      more than one try, so the retry does not make a single load-refused outsider count as proof;
      a connection that gets through fails at once.
- [x] Tests: owner refused three times then connecting passes; always refused fails within the
      window; outsider let through fails and is tried once; broken owner test fails after one try;
      the check's deadline ends the tries. Removing the retry turns the first case red.
- [x] Docs: `architecture/security.md` guard paragraph.
- [x] Review: tries paced to the end of the window; shipped defaults tested to fit inside one check;
      wording narrowed to what was measured; the guard code moved to `accounts_sam_tools_guard.go`
      (file size rule).
- [x] Go review: loop exits after its last pause (no tries back to back); tests bound the tries to
      the window and the run time to the check's deadline; each guard proven red when removed.
- [ ] Live on a Mac under the same load: listeners stay open; with the rules removed the guard
      still closes them at once. Also measure whether a chat's own calls to its listener are refused
      under that load (the user-visible half; this PR does not change it).

## Acceptance criteria

- Under loopback load that refuses some owner connections, the guard does not close the listeners.
- Rules removed, or an outsider let through, still close every listener at the next check.
- Worst case: a check where the owner is always refused takes up to about 3 s plus one try longer
  than before (inside the 10 s check bound) and then fails as before. Checks run one at a time
  (`guardMu`), so while the owner keeps being refused, each queued check (chat starts waiting to open
  listeners) pays that window in turn.
