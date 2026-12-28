# Own Linux machines: SAM AI proxy through a local address

Part 3 of task 01MAYEXBFEZGFWHHN99M8QQCBD (taken over by 01MAYW18NF7ZF7V5STWH8G0PEF). Builds on
#3340 (rented VMs). Idea 01MAXAHEFM7GTP8V7VBYKQZ26A.

## Problem

In SAM AI proxy mode a chat on a person's own Linux machine still gives its coding agent the
workspace credential as its AI key (`prepareAIRoute` records `runtime_not_covered`). Rented VMs
stopped doing that in #3340.

## Research

- Own machine slots run the agent in standalone mode (`NODE_ROLE=standalone`,
  `internal/machine/slots.go`), as the same user as the coding agent, which is its child.
- A Linux slot has a network namespace of its own (`SAM_SLOT_OWN_NETWORK`,
  `machine.SlotHasOwnNetwork`). Instant containers and own Macs share a loopback with other chats or
  slots, so a listener there would serve more than its chat.
- `samtools.Open` with an empty namespace listens on this process's own loopback with a plain
  `net.Listen`: no `setns`, no capability needed.
- The relay guard (`isSamToolsProxyPort`) refuses a host's listener port through
  `SessionHost.SamToolsProxyPort`, so the new listener must set it.
- Boundary: the slot agent and slot-init are non-dumpable (`childenv.HardenProcess`); the slot
  container drops every capability with `no-new-privileges` (`slotArgs`). A hardening failure is
  only logged: `tasks/backlog/2026-12-27-agent-hardening-failure-not-reported.md`.
- Out of scope here: passthrough providers and Codex subscription refresh (PR 2,
  `sam/codex-refresh-local-route`); moving every workspace callback into the machine service
  (recorded as an idea, not built).

## Implementation Checklist

- [x] `SamToolsConfig.OwnNetwork`, set by `samToolsConfig` for standalone agents in a slot with a
      network of its own
- [x] `prepareAIRoute`: an own-network standalone start opens the route; others keep
      `runtime_not_covered`; switch, endpoint and credential checks unchanged; records name the runtime
- [x] `samToolsState.ensureOwn`: listener on the process's own loopback, relay guard port set,
      kept across agent restarts, closed with the host
- [x] Tests through the real start path: stand-in only (attack + owner path) for every SAM AI proxy
      harness, restart/close, refusal on a listener failure, switched-off record, config wiring
- [x] Boundary proof: same-user memory read of a dumpable process finds the credential; a hardened
      one cannot be opened (`TestHardenProcessBlocksSameUserReadsOfMemory`)
- [x] Docs: security architecture, VM agent reference, CLAUDE.md, env reference
- [x] Idea recorded: move every workspace callback into the machine service (idea 01MAYZGEJ0NR691BZ6Z01BAYMR)
- [x] Reviewers: security-auditor ADDRESSED (wording narrowed, memory test tightened); go-specialist
      ADDRESSED (realistic machine stand-in fixture, listener closes when the chat leaves SAM mode,
      permission-error asserts); task-completion-validator WARN, addressed in 42ddf85ef
      (listener-failure test, docs). Live proof must also check the real agent process's environ,
      cmdline and HOME files.
- [ ] Live proof on a staging own Linux machine (or as feasible), video, merge

## Acceptance Criteria

- [ ] A SAM AI proxy chat on an own Linux slot gets a `127.0.0.1` base address and the stand-in; no
      workspace credential in its env, args, or config files; model calls work
- [ ] Instant and own Macs unchanged and recorded as `runtime_not_covered`
- [ ] Other provider modes unchanged
