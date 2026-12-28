# Keep an own machine's slot shield record correct across an agent downgrade

Found by the security review of PR #3322 (`tasks/archive/2026-12-27-own-linux-machine-mcp-token-renewal.md`).

## Problem

An own machine's broker passes on a SAM MCP token renewal only for a slot whose record says its secret has been
shielded since the slot was created (`Slot.SecretShielded`, `packages/vm-agent/internal/machine/slots.go`). The
record is set when the slot is created and cleared by any start without the protection.

A machine agent from before #3322 does not know the field. If a machine moves back to such a version (an
installation rolling back a release), that version can start a slot the newer agent created, with Docker's `--init`
and without the start-up protection, and the record may keep the field. When the machine moves forward again, the
record still says shielded.

This needs a downgrade to a release before #3322 and a slot start during it. It has not been observed.

The same holds on a Mac, where the protection is the pipe hand-over (`CALLBACK_TOKEN_FD`) and the hardened-runtime
signature (`agentMemoryProtected` in `packages/vm-agent/internal/machine/accounts_signature.go`): an agent from
before #3322 starts a slot without either and leaves the record as it found it. One from between #3322 and #3328
clears it, because its Mac launcher reports no protection.

## Acceptance Criteria

- [ ] Decide how a newer agent recognises that an older one ran in between (for example a marker the newer
      supervisor writes and an older one cannot keep, or checking at start-up that every running slot runs
      `slot-init`), and clear the record for every slot an older agent may have started
- [ ] A test drives a slot through: created shielded, started by the older start-up, adopted by the newer agent,
      and asserts the broker refuses its MCP token renewal, for a Linux slot and for a Mac slot
