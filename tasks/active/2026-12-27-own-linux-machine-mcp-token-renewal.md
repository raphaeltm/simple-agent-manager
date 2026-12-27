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
- [x] Broker: `launcher.ShieldsSecret()`; a slot's `SecretShielded` record is set at creation and cleared
      by any start without the protection; the broker forwards every MCP token renewal and adds
      `slotSecretShielded: true` only for a slot with the record, so SAM gives its designed refusal (with
      `expiresAt`, keeping the hard-stop warning) otherwise; callback-token renewal unchanged
- [x] Go unit tests for the marker and the persisted record; guard deletion verified red
- [x] Shared field contract: `packages/vm-agent/internal/machine/testdata/mcp-token-renewal-forwarded.json`
      is checked by the Go broker test (key set) and the API real-SQL test (accepted body)
- [x] Real-Docker test (`container_live_test.go`, CI `vm-agent-integration`): no process or slot file
      holds the slot secret's value, a container slot renews with the marker, a slot without the record
      gets no marker even after a restart; the new slot a sleep and wake creates gets it
- [x] Docs: `security.md`, api-reference skill; deferred-renewal wording notes the idle TTL
- [x] Narrow idea `01MAW0S18AH1DVTBHE8R17RNNT` to Macs (retitled "Renew SAM MCP tokens on own Macs";
      widen it back if this PR closes unmerged)
- [ ] Staging proof on a Linux machine: not available (see below)
- [x] Security review fixes: the record is set at slot creation and only cleared later; the broker adds
      `slotSecretShielded` and the Worker requires it for own machines (a broker from before the check
      gets the refusal); a retry by the same install keeps the enrolled OS; test for a second machine's row
- [x] Deferred (LOW): records across an agent downgrade
      (`tasks/backlog/2026-12-27-own-machine-shield-record-across-downgrade.md`); start-up hardening
      failure (not a practical path: `prctl(PR_SET_DUMPABLE, 0)` fails only on an invalid argument, and
      `HardenProcess` reads the flag back)
- [x] Reviewers: security-auditor ADDRESSED, go-specialist ADDRESSED, task-completion-validator
      ADDRESSED (its "live test skipped on a draft" finding: the dispatched CI run executes it; stale
      comments, the lost lifetime warning and the field contract fixed)

## Staging Proof

Not shown live. No physical or rented Linux machine is available to agents. A systemd container inside the agent
workspace was tried and stopped before enrolling: the workspace runs on a host kernel that restricts unprivileged user
namespaces, so the agent would load an AppArmor profile, which Debian 12's parser cannot read
(`tasks/backlog/2026-12-27-own-machine-debian12-apparmor-abi.md`), and loading it with a newer parser would change the
host kernel's policy. The coordinator declined that variant.

- [ ] Live proof on a Linux machine enrolled in staging, if one is provided (decision pending with Raphaël)

## Acceptance Criteria

- [ ] An own Linux machine's chat gets a renewed SAM MCP token and keeps its SAM tools (tests only:
      real-SQL route test and the real-Docker broker test; not shown live)
- [x] An own Mac, or an own machine with missing or unreadable facts, is refused, token untouched (real-SQL
      tests)
- [x] A workspace whose slot was created by an earlier agent is refused (the broker sends no marker),
      also after a restart; the new slot a sleep and wake creates renews (Go unit and real-Docker tests)
- [ ] Not merged without the coordinator's go
