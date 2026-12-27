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

- [ ] After a machine is deleted, a chat that was open on it shows that it ended, and why, in plain words
- [ ] An open page learns this without a reload
- [ ] A sleeping chat with a backup is not affected and still wakes elsewhere
- [ ] A test drives the real deletion route with an open and a sleeping chat
