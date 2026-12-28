# SAM tools through a local address on own Macs

## Problem

On a person's own Linux machine and on rented VMs, the coding agent reaches SAM tools through a
local address and never holds a SAM credential (#3329, #3336). Own Macs still hand the agent its
token. This slice gives own Macs the same design (idea `01MAXAHEFM7GTP8V7VBYKQZ26A`).

## Research findings

- On a Mac each chat's workspace runs as its own hidden macOS account (`accountLauncher`,
  `packages/vm-agent/internal/machine/accounts.go`). The accounts share the machine's network; there
  is no per-workspace network namespace to open a listener in, which is why the Linux slice left
  Macs on the direct configuration (`errNoSlotNetwork`).
- The machine service already loads a packet filter anchor for the cloud-metadata rule
  (`com.apple/org.simple-agent-manager`). pf can match a TCP socket's owning user.
- The shared proxy accepts a listener hook (`samtools.Config.Listen`), so the Mac needs no change in
  `internal/samtools`.
- Staging data: at most 3 agent sessions per workspace (657 workspaces with 1, 5 with 2, 3 with 3).
  8 ports per workspace leaves headroom.
- macOS hands out ephemeral ports from 49152. SAM's chat agent ports are 18200–20199.

## Design

- Each account number `n` has a block of 8 ports, `40000 + 8n` to `40000 + 8n + 7`. The 1000
  account numbers fill 40000–47999.
- pf rules on `lo0` keep a block's port to its account's user (outbound) and to root listeners
  (inbound). The rules load before any listener opens.
- Root binds every port of a block before the account's user runs anything and holds them until the
  workspace is deleted; listeners borrow a held port.
- Before a listener opens, and on every settle tick, the service checks that the filter is enabled,
  the rules are loaded, and a real connection from another account is refused. If not, every
  listener closes and the reason is recorded in the node's error log.
- A chat that finds no free port in its block, or a machine whose filter is off, gets no SAM tools
  and a recorded reason; it never gets the token.

## Implementation checklist

- [x] `accounts_sam_tools.go`: port blocks, filter rules, rule load, guard with a real connection check
- [x] `sam_tools_ports.go`: held ports, borrowed listeners, hold at slot start, release at deletion
- [x] `sam_tools_guard.go`: guard on settle, close on failure, node error reports
- [x] `sam_tools.go`, `slots.go`, `slots_settle.go`: wire holds, guard and reasons; remove `errNoSlotNetwork`
- [x] Uninstall flushes both anchors
- [x] Tests: block port and stand-in, hold before start, ninth chat withheld with a reason, taken port
      skipped and reclaimed, filter missing closes and recovers, number reuse, service restart, rules text
- [x] Bare probe on the Mac: by-user matching on loopback works as the design needs (all five checks passed, 2026-12-28 14:33Z)
- [x] Docs: `security.md` (own-Mac section), `webhook-triggers.md`, `reference/vm-agent.md`
- [ ] Live proof on the Mac (staging): another account is refused; stopping the filter closes the
      listeners and restoring it brings them back; restart and stop/resume under a running chat; each
      root forwarding path refuses the SAM tools port, with a neighbouring-port control
- [ ] Mac left clean (no SAM accounts, files, launch daemon or enrolment)

## Acceptance criteria

- [ ] A chat on an own Mac receives a local address and a stand-in; the real token stays with the
      machine service (unit test + live presence check)
- [ ] No listener is open while the filter rules are not in force (unit test + live)
- [ ] Another account cannot reach a chat's listener (live)
- [ ] A chat that cannot get SAM tools safely starts without them and the reason is recorded (unit test)
- [ ] Restart and stop/resume keep SAM tools working (unit test + live)
