# Update Docker on a person's own machine from SAM

## Problem

A person's own machine can be hard to reach, and SAM neither shows how old its tools are nor lets
the owner update them. Decided by Raphaël on 2026-12-27: a button from the start, "absolutely
thorough in terms of security", with 2FA, no arbitrary commands, the update built into SAM's own
program on the machine; an old tool only warns. Plan: idea `01MAWEKHEH6XPMSYAZR5Q3DY4H`.

## Findings

- `requireRecentSecondFactor` (`apps/api/src/middleware/two-factor.ts`) passes when the account has
  no second factor. This feature needs a check that does not.
- The machine asks SAM every two minutes with its own key (`renew` in
  `packages/vm-agent/internal/machine/client.go`), so a request can wait there. No new way in.
- The supervisor runs as root under systemd and can be restarted or updated at any time
  (`service.go`, `trial.go`). A package installation must not end with it.
- Restarting Docker ends every slot. `settle` in `slots.go` starts them again, as after a reboot.
- `provision` in `server.go` already waits before it starts a slot (`prepared`), so a new chat can
  wait for an update the same way.
- The installation's operator can already replace the program on a machine that joined. A second
  factor protects against a stolen session and against agents, not against the operator.

## Checklist

- [ ] D1: `machine_tool_updates`, and what each machine reports about its tools
- [ ] API: request (owner, 2FA set up and just proven, one proof per update, app origin, no agent
      session), take and finish (machine key), expiry, email, admin switch
- [ ] Machine: tool versions; Docker update through apt with a fixed package list, a trial run, no
      shell, in its own systemd unit; result survives a restart of the service
- [ ] No slot starts and no self-update while it runs
- [ ] Web: versions, warnings, button, confirmation with open chats, 2FA prompt, progress, result
- [ ] Help pages, security architecture, API reference, admin settings
- [ ] CI: the real update on a real Docker host
- [ ] Reviews, staging with a rented Linux machine, video

## Acceptance criteria

- [ ] A request without a second factor set up, without a fresh proof, with a used proof, from an
      agent session, from another origin, or for somebody else's machine is refused
- [ ] The machine refuses a tool name it does not know, and an expired or already taken request
- [ ] An update that would touch a package outside the fixed list changes nothing and says so
- [ ] Docker on a real Ubuntu machine is updated from the machine's page, with a chat open that
      comes back
- [ ] A restart of SAM's service during the update loses neither the update nor its result
- [ ] An old tool shows a warning, and chats still start on the machine
