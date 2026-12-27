# Renew SAM MCP tokens on own Linux machines

## Problem

PR #3319 lets the VM agent renew a session's SAM MCP token before its hard lifetime
(`MCP_TOKEN_MAX_LIFETIME_SECONDS`, 24 hours by default), so a long session keeps its SAM tools.
It refused every own machine (`node_class = 'user-owned'`) with 403 `MCP_TOKEN_RENEWAL_UNAVAILABLE`.
This task extends renewal to own Linux machines. Own Macs stay refused (see below).

## Research Findings

- The renew route (`renewWorkspaceMcpToken`, `apps/api/src/services/mcp-token-renewal.ts`) needs the
  workspace callback token, the node token and the MCP token. On an own machine the node token is held
  by the machine's broker (`packages/vm-agent/internal/machine/broker.go`), which swaps a per-workspace
  slot secret for it (`renewWorkspaceToken`).
- On Linux each workspace runs in a container whose first process is `slot-init` (#3304), which keeps
  the workspace's environment unreadable to the chat's processes. Slots started before #3304 use
  Docker's `--init` and keep that start-up until they next start
  (`tasks/backlog/2026-12-27-own-machine-running-slots-keep-docker-init.md`).
- On a Mac each workspace runs as its own macOS account (`accountLauncher`); the start-up protection
  is Linux-only (`tasks/backlog/2026-12-27-own-machine-mac-agent-start-up-protection.md`). Macs stay
  refused until that task is done; idea `01MAW0S18AH1DVTBHE8R17RNNT` tracks renewal on Macs.
- The machine's OS is stored only in `machine_enrollments.facts_json` (unique `node_id`), written only
  by enrollment (`claimMachine` in `apps/api/src/services/machine-enrollment.ts`) with the single-use
  join code of the same install, and parsed by `readStoredFacts`. The server gate depends on that
  single writer: a future route that updates machine facts must keep the enrolled OS.
- The VM agent latches a 403 `MCP_TOKEN_RENEWAL_UNAVAILABLE` and does not retry
  (`packages/vm-agent/internal/server/workspace_mcp_token_renewal.go`); an answer without
  `details.expiresAt` records no hard-stop warning.

## Implementation Checklist

- [x] Server gate: own machine renews only when its stored facts say `os: linux`; darwin, missing or
      unreadable facts refuse (`apps/api/src/services/mcp-token-renewal-runtime-gate.ts`)
- [x] Distinct refusal messages per reason
- [x] Real-SQL tests: Linux renews, darwin/missing/broken/unknown OS refused and the token untouched,
      managed-node control
- [x] Broker: `launcher.ShieldsSecret()`; every successful start records `Slot.SecretShielded`; the
      broker refuses an MCP token renewal for a slot without it, callback-token renewal unchanged
- [x] Go unit tests for the broker refusal and the persisted record; guard deletion verified red
- [x] Real-Docker test (`container_live_test.go`, CI `vm-agent-integration`): no process in a slot
      exposes the slot secret, a container slot renews, a slot without the record is refused until it
      starts again
- [x] Docs: `security.md`, api-reference skill; deferred-renewal wording notes the idle TTL
- [ ] Narrow idea `01MAW0S18AH1DVTBHE8R17RNNT` to Macs
- [ ] Staging proof on a Linux machine (see below), annotated MP4 in the Library
- [ ] Reviewers: task-completion-validator, security-auditor, go-specialist (one at a time)

## Staging Proof Plan

No physical or rented Linux machine is available. The proof uses one privileged `debian:12`
container with systemd as process 1 inside this workspace's own Docker daemon, with Docker installed
from the distribution or Docker's packages, running the normal install command against `staging`.
Nothing from the agent workspace is mounted or passed in. The PR lists what differs from a person's
machine as a result.

- [ ] Renewal lead shortened by setting; a chat on that machine; token renewed; idle restart; SAM
      tools work afterwards
- [ ] Machine removed in SAM, container, volumes and image removed; before/after evidence

## Acceptance Criteria

- [ ] An own Linux machine's chat gets a renewed SAM MCP token and keeps its SAM tools
- [ ] An own Mac, or an own machine with missing or unreadable facts, is refused, token untouched
- [ ] A workspace that is not running in a container started by the current agent is refused by the
      broker until it starts again
- [ ] Not merged without the coordinator's go
