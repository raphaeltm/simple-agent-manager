# Own Linux: tie "this service started the slot's agent" to the container, not a flag

## Problem

`Slot.LocalSamTools` (`packages/vm-agent/internal/machine/slots.go`) records that the machine
service started the slot's agent from its own binary, so only those agents get a SAM tools stand-in
and a local address; slots started by an earlier service keep the direct configuration.

The flag is a boolean in the slot's record. An earlier service drops it only when it rewrites the
record, and its container start path writes nothing. So this sequence leaves it set for an agent
the earlier service started:

1. The current service starts the slot (flag set).
2. The machine is downgraded and rebooted; the earlier service starts the slot again.
3. The machine is upgraded while that slot keeps running.

That chat's SAM tools then get a stand-in the earlier agent may not handle, so its SAM tools may not
work until the slot restarts. No token reaches the slot; the cost is broken tools for that chat.

## Context

Found by the go-specialist review of PR #3336 (finding L2, LOW). Deferred because the sequence
needs a downgrade, a reboot and an upgrade with no slot restart, and the fix needs a unique
container identity, which the launcher does not record today.

## Acceptance Criteria

- [ ] The record keeps the identity of the container this service started (the Docker container ID,
      unique across reboots; not the netns inode or PID, which can repeat after a reboot).
- [ ] `proxySessionTools` gives a stand-in only when the running container is that one.
- [ ] A test drives the downgrade-then-upgrade sequence through the real start path and asserts the
      direct configuration, with a control that a slot this service started still gets a stand-in.
