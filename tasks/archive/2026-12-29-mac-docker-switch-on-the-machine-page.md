# Own Mac: switch Docker on and off on the machine's page

## Problem

Docker for chats on an own Mac exists since PR #3339, off by default. It can only be switched with
`sudo /opt/sam/bin/vm-agent machine docker on|off` in the Mac's Terminal, and the app does not show
whether it is on. Raphaël, 2026-12-29: "In the UI, let's make it clear/easy. [...] So we should make it
obvious and easy for them to change while keeping things as safe as possible by default."

## Research findings

- A page may already cause one root action on an own machine: updating Docker on Linux
  (`apps/api/src/services/machine-tool-updates.ts`, `packages/vm-agent/internal/machine/tool_update.go`).
  SAM sends an ID and a name; the actions are compiled into the machine (`toolUpdaters`). It needs a
  fresh second factor, a 24 h wait after a factor changed, and the machine's passkey lock if there is
  one. The lock's signature covers the name. Two more names, `docker-on` and `docker-off`, get all of it.
- `toolUpdaters["darwin"]` is empty, so a Mac reports no lock (`reportLock`) and refuses `machine lock`.
  With an action there, both work on a Mac.
- `startToolUpdate` / `toolUpdateRuns` use systemd. A Mac needs its own way: a process that outlives a
  restart of the service, and a certain answer to "does it still run?".
- `updateTool` holds new chats while an update runs. Switching Docker on can take 20 minutes (download
  of ~350 MB), and the command in the Terminal holds nobody. Chats must not wait for it.
- A Mac reports `macos` and `xcode` only (`macReport`). It must say whether Docker is on. An older API
  must not take that for an updatable Docker, so `canUpdate` stays false and a new field carries it.
- `switchOn` calls `newAccountLauncher`, which also reloads the SAM tools rules from another process
  (`tasks/backlog/2026-12-29-mac-docker-on-leaves-sam-tools-rules-to-the-service.md`). A button makes
  that more frequent, so it is fixed here.
- The alert email and the page's texts say "update of docker".
- `architecture/security.md` says "SAM's API and pages cannot switch it on". This change ends that.
- `machine_tool_updates.tool` has no CHECK on names: no migration.

## State changes

The existing atomic operations are reused unchanged (one open request per machine, one request per
confirmation, taken once), so no new model. What is new:

| Docker is                     | asked for                              | result                                                                  |
| ----------------------------- | -------------------------------------- | ----------------------------------------------------------------------- |
| off                           | on                                     | on, or off again if it does not start (`switchOn`)                      |
| on                            | on (stale page, or Terminal was first) | nothing happens, `current`; the owner's sizes stay                      |
| on                            | off                                    | off, everything in it deleted                                           |
| off                           | off                                    | nothing happens, `current`                                              |
| changing in the Terminal      | either                                 | waits for `docker.lock`, then as above                                  |
| service restarts meanwhile    |                                        | the process goes on; the next service finds it by its file lock         |
| Mac restarts while it goes on |                                        | `interrupted`; Docker is off, because its settings file is written last |
| removal fails or is cut off   |                                        | counts as on (`docker.removing`) until all is gone; no new chat uses it |

## Implementation checklist

- [x] Shared types: action names, `MachineTool.switch`
- [x] vm-agent: report whether Docker is on; `docker-on` and `docker-off`; run them apart from the
      service on a Mac; do not hold new chats; lock works on a Mac
- [x] vm-agent: `switchOn` leaves the SAM tools rules to the service (closes the backlog task)
- [x] API: accept the two names only when the machine says Docker is off or on; email texts; setting text
- [x] Web: row with state, button, clear dialogs, results; fallback to the command where the page cannot
- [x] Docs: `guides/own-machines.md`, `architecture/security.md`, `guides/admin-settings.md`, API reference
- [x] Playwright audit, phone and desktop, both themes
- [x] What the reviews found (PR #3355)

Merge gate: staging with the real Mac: on and off from the page, two chats, with and without a lock; also
the open test of PR #3339 with real chats. The result is in PR #3355.

## Found on the way

- Docker answered some seconds before Colima was done. In that time containers could not look up names, and
  Colima then started Docker once more. `await` now waits for Colima as well. Seen on the rented Mac: 20 checks of
  `TestDockerOnARealMac` failed before, none after.
- The live tests on a Mac did not compile since PR #3341 (`answered` declared twice), and would have used the unit
  tests' stand-in for the packet filter. Both are fixed.

- The process first had a session of its own, so that launchd would not end it. The live test passed without
  that too: `AbandonProcessGroup` in the service's definition is what protects it. The extra session is gone.
- `remove` deleted the settings file first, so a failed removal looked like "off" and could not be repeated from
  the page. Four of six reviewers found it.

## Acceptance criteria

Checked by the tests of the API, the machine and the web app, and on the rented Mac by
`TestDockerSwitchOnARealMac` and `TestDockerOnARealMac`.

- [x] A Mac that never had Docker shows it as off, and nothing but a confirmed request or the command
      switches it on
- [x] The dialog says that chats are no longer kept apart, and what it costs, before Docker goes on; and
      that everything in it is deleted before it goes off
- [x] Without a second factor, with one changed in the last 24 hours, from an agent session or for
      another person's machine the request is refused
- [x] With a lock on the Mac, a request without its signature is refused by the Mac itself, and a
      signature for "on" does not count for "off"
- [x] An older machine shows no switch; an older API ignores the new field
- [x] Switching on from the page changes no SAM tools rule of a running chat
- [x] A restart of SAM's service during the change does not cut it off, and the result reaches SAM

## References

Rules 02, 04, 10, 13, 17, 22, 23, 24, 28, 54, 61, 80, 81. Idea 01MAX4AMHCEDBXZJECR2ZBE27C. PRs #3324, #3332, #3339, #3341.
