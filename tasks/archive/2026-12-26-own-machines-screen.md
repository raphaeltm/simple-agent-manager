# "Add a machine" screen and help pages

Second of four PRs for idea `01KY7M8N1RBC4ZV6ZKSNG878B3`. Depends on PR #3289 (a Linux machine of
your own runs chats), which joins machines through the API only.

## Problem

People cannot add, watch, rename, move or remove their own machine without calling the API, and
several screens describe such a machine with words meant for rented servers.

## Research findings

- API today (`apps/api/src/routes/machines.ts`): list, create a join code, `install.sh`, `enroll`,
  `/:nodeId/token`. The list's `id` is the join record; `nodeId` is the machine. Removal is
  `DELETE /api/nodes/:nodeId`. Rename and move do not exist.
- Screens: `apps/web/src/pages/Nodes.tsx`, `Node.tsx`, `components/node/`,
  `components/compute-pool/ComputePoolEditor.tsx`, `components/project-settings/DefaultCapacityPoolsPanel.tsx`.
- A machine is in exactly one pool. Project pools need a project owner or admin, installation pools an
  installation admin; anyone may add to their own pool. Five machines per person (admin setting).
- A person's own pool that holds only a machine outranks the installation's cloud pool for their chats.
- Docker must be on the machine first; the installer says so and does not use up the code.
- Agents have no `sudo` in a workspace on an own machine, but can run containers.
- Review of PR #3289 found a race in `packages/vm-agent/internal/machine` (reproduced with an overlay
  test): a create that arrives while the delete of the same workspace is still running is accepted,
  the delete then erases its record, and the workspace runs until `uninstall` with nobody knowing it.
  Deferred to this PR because machines cannot be added from the app before it; it blocks this merge.

## Implementation checklist

### Blocking leftovers from PR #3289

- [x] Note the deletion as soon as it is marked, before the slot's start is cancelled (`machine/server.go`)
- [x] `provision` returns when its slot record is gone or being deleted, checked under the workspace lock (`machine/slots.go`)
- [x] Test: a create during a running delete starts no container and leaves no record; red without the fix
- [x] The halfway-expiry test also asserts that the deletion ends early (`machine/deletion_test.go`)
- [x] `prepareStandaloneWorkspaceRuntime` persists a snapshot of the runtime, not the live one (`server/standalone_workspace.go`)

### API

- [x] `PATCH /api/machines/:nodeId`: rename, and move to another pool with the same permission checks as adding
- [x] Moving refuses or explains when chats are open; membership stays in exactly one pool
      (the form says that open chats keep running and new ones follow the pool)

### Screen

- [x] "Add a machine": name, pool, the command with a copy button and its expiry, then "waiting" until the machine is online
- [x] Machine list and page: online or off, last heard from, pool, open chats, rename, move, remove
- [x] "Remove" in place of "Delete Node", with a confirmation that says what happens to chats and files and how to uninstall
- [x] A machine that is off reads as off, not "Running / Unhealthy"
- [x] No "Type unknown", "Compatibility estimate", "Provider Unknown", "configured empty", "no eligible offerings" or "When full: wait for capacity" for own machines
- [x] The pool editor does not call a pool with a machine "Empty · Instant sessions only" (`ComputePoolEditor.tsx`)
- [x] A chat refused because the machine is off or full shows that sentence first, without "could not automatically classify" or `node_selection`
- [x] Say so when a person's own pool will take over their chats from the installation's pool

### Help

- [x] Help page: what you need (Docker), joining, what agents may do, power cuts, removing and uninstalling
- [x] Self-hosting and API docs updated; the "+" session limitation noted
      (`guides/own-machines.md`, linked from compute pools; self-hosting needed no change because joining
      needs no setup by the installation. The "+" problem is older and happens on cloud machines too:
      `tasks/backlog/2026-12-22-workspace-plus-menu-agent-invisible-on-chat-workspace.md`)

## Acceptance criteria

1. A person adds a Linux machine from the app with one copied command and sees it come online without reloading.
2. They can rename it, move it to another pool they may manage, and remove it; someone without the right cannot.
3. An own machine that is off, full or removed is described in plain words everywhere it appears.
4. Works at 375 px and 1280 px, with long names, no machines, many machines and errors.
5. A create that races a delete leaves nothing running on the machine.

## References

- `tasks/archive/2026-12-26-own-linux-machines.md` (after PR #3289), rules 04, 17, 24, 48, 80
