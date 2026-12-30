# A superseded agent selection still launches its agent

## Problem

`SessionHost.startSelectedAgent` (`packages/vm-agent/internal/acp/session_host_selection.go`)
never checks whether a newer selection replaced the one it is finishing. Each selection fetches its
credential and installs its binary outside `h.mu`, and then launches. Two orderings go wrong. Both
reproduce the same way on `main` a98bcb872 and on the #3405 branch:

1. **An orphaned process.** Claude is selected, then codex (which fails), then claude again while
   the first claude selection is still fetching. Both claude selections launch a process, and
   `h.process` keeps only the last one, so `Stop` never reaches the first.
2. **The wrong agent reported.** Claude is selected, then codex (which fails), and the claude
   selection then finishes. The host shows `ready` with `agentType=openai-codex` while a claude
   process runs. A later codex selection is skipped as "already running".

#3392 retries the credential lookup for up to about 30 s, which makes the window where a selection
can be replaced much wider than before.

## Context

Found by the go-specialist review of #3405 (merge of #3392) on 2026-12-30. The reviewer reproduced
both orderings in throwaway tests. #3405 does not change `startSelectedAgent`.

## Proposed fix

Give each selection a generation number when `beginAgentSelection` admits it. Before
`startAgent`, and again before the host's status and process are set, check under `h.mu` that the
selection is still the newest. If it is not, abandon it: launch nothing, or stop the process it
just launched.

## Acceptance Criteria

- [ ] Ordering 1 spawns one process, and `Stop` leaves none running.
- [ ] Ordering 2 leaves the host either running the agent type it reports or showing the newer
      selection's failure, never a process of another type.
- [ ] Each ordering has a test with controlled ordering (a credential fetch held open) that is red
      without the fix.
