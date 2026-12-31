# The workspace page's reads wait for Stop's answer (part 2)

Part 1 (#3408) paused the page's timed reads of the machine while Stop waits for its answer.
This part covers the reads that did not go through those timers, and two messages the page
lost. PR #3417.

## Research findings

- `useWorkspaceCore.ts` reloads the workspace once when its connection token first arrives. That
  effect did not look at Stop, so a token arriving late sent a read to the machine mid-Stop.
- `loadWorkspaceState()` reads the workspace, then the machine's agent sessions. Stop pressed
  between the two did not hold back the second read.
- A failed read replaced a refused Stop's message, and the next good read then cleared it.
- `handleRemoveWorktree()` in `useWorkspaceNavigation.ts` relied on the list read after the
  removal. When that read failed, the removed worktree stayed listed.
- The effect of the token guards is hidden in tests by the page's own poll, so a test of them has
  to turn that poll off.
- Found in the browser audit: one very long branch name pushed every "Remove" button out of the
  worktree menu (`WorktreeSelector.tsx`).

## Checklist

- [x] The reload on first token waits until Stop is answered, and runs only if the workspace is
      still running
- [x] A read already waiting when Stop is pressed uses SAM's own record of the sessions
- [x] A failed read does not replace an action's message
- [x] A removed worktree leaves the list at once
- [x] A long branch name is cut short in the worktree menu; "Remove" stays in view
- [x] Each guard removed once, its test seen red
- [x] A workspace that runs again is read with its new token (test added in review)
- [x] Browser audit at 375x667 and 1280x800
- [x] Staging: a rented VM, Stop pressed before the page was connected and held for 7 s. This page
      read the workspace on its machine 0 times; `main`'s page in the same run read it once.
      Repeated on the final commit; the recording is in the PR

## Acceptance criteria

- [x] While Stop waits, the page makes no background read of the workspace on its machine (agent
      sessions, ports, events, git status, worktrees), whenever the token arrives. The node's
      health figures go on: the machine's agent answers them, and Stop does not end it. A panel
      the person opens (files, git changes) reads as before:
      `workspace-own-machine-stop-resume.test.tsx`, `own-machine-stop-audit.spec.ts`
- [x] After a refused Stop those reads run at once: same files. One exception: when the page was
      already connected before Stop, the agent sessions come with its next 5 s poll
- [x] After an accepted Stop the late token causes no read: `workspace-own-machine-stop-resume.test.tsx`
- [x] A refused Stop's message survives failed and good reads until dismissed, unless the
      workspace is gone:
      `workspace-own-machine-stop.test.tsx`, `own-machine-stop-audit.spec.ts`
- [x] A removed worktree is gone from the list when the list cannot be read again:
      `workspace.test.tsx`, `own-machine-stop-audit.spec.ts`

## References

`.claude/rules/48-stale-while-revalidate-ui.md`, `.claude/rules/62-tests-must-observe-the-real-trigger.md`
