# A chat that was open when its machine was deleted still says "Active"

## Problem

Deleting a machine (`DELETE /api/nodes/:id`, `deleteNodeRoute`) cancels the task of a chat that is open
on it, but the chat itself stays `active`. The page shows "Active" and "Agent idle, ready to sleep". The
next message is answered with "Wake failed: SAM could not find the retained sleep snapshot for this
conversation. (sleeping_snapshot_missing)", and the page shows "Agent working" for a while.

A person cannot tell that the machine is gone, or that the chat cannot go on.

## Context

Seen on staging on 2026-12-27 while removing an own Mac with two open chats (PR #3293). The route is the
same for every kind of machine and older than own machines. The machine itself behaves: it ends the
processes of its chats within a minute.

## Acceptance criteria

- [x] After a machine is deleted, a chat that was open on it shows that it ended, and why, in plain words
- [x] An open page learns this without a reload
- [x] A sleeping chat with a backup is not affected and still wakes elsewhere
- [x] A test drives the real deletion route with an open and a sleeping chat

## What broke, and why

`finalizeWorkspaceLifecycleClosure` keeps a chat open while its sleep is under way, because the chat may still wake. A
machine that is removed ends that sleep for good, but the finalizer was not told, so the chat waited for the sweep. The
owner's own removal of a machine (`completeAttestedNodeRemoval`) did not call the finalizer at all. Nothing told the reader
why a chat ended.

**Class of bug:** a rule that protects work which can still be recovered, applied after the recovery became impossible.

**Why it was not caught:** the tests called the finalizer with a chat that had no sleep under way. No test deleted a machine
through its route with an open chat.

## What was done

- Each way of removing a machine that chats run on passes `machineRemoved`. An open chat then ends at once, with a message
  that says why. A chat that sleeps with a backup is kept (`closeChatOfDeletedSleepWorkspace`), and
  `apps/api/tests/unit/routes/node-delete-real-sql.test.ts` proves it can still wake.
- A chat whose sleep is almost done when the machine goes also ends: the sleep's last step refuses a deleted workspace
  (`completeSleepTeardown`), so waiting for it would only delay the reason.
- The chat page shows that message opened, and stays at the end when the chat ends, also on a phone
  (`useStayAtEndWhenChatEnds.ts`). A chat that opened away from its end moves to the reason too. Only a reader who scrolled
  up keeps their place.

**Process fix:** `apps/api/tests/workers/node-delete-open-chat.test.ts` drives the real deletion route with open, sleeping
and already ended chats. `sam-notice-rows-audit.spec.ts` checks in a browser that the whole reason is in view.
