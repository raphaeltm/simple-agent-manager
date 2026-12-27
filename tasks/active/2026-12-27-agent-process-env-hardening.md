# Do not pass control-plane credentials to agent processes

## Problem

On hosts where the VM agent starts the coding agent directly (Instant / cf-container chats, and
machines a person added), processes the agent starts should get the environment they need and
nothing that belongs to the VM agent's own conversation with the control plane. This task keeps
the VM agent's control-plane credentials (`CALLBACK_TOKEN`, `CALLBACK_TOKEN_FILE`,
`BOOTSTRAP_TOKEN`) out of every child process, and refuses a node lifecycle callback that Instant
nodes never need.

Background and details: SAM idea `01MATRZ4F0CXJC1EDZR7DK17CX`.

## Research Findings

- `CALLBACK_TOKEN` reaches the standalone VM agent through its container environment
  (`apps/api/src/durable-objects/vm-agent-container.ts`, `startRuntime()`), and the slot
  environment on a person's own machine (`internal/machine/slots.go`, `environment()`).
  `internal/config/config_load.go` reads it once at startup.
- Child processes started with an explicit environment built from `os.Environ()`:
  `acp/process_local.go` (the coding agent), `server/workspace_exec.go`, `server/session_exec.go`,
  `server/standalone_workspace.go`, `server/session_snapshot_entries.go`,
  `server/session_snapshot_remote.go`, `deploy/compose.go` (2), `publish/build.go`,
  `resourcemon/docker_events.go`, `server/eviction.go`. Other children use a nil environment and
  inherit the process environment.
- VM devcontainer and lightweight VM runtimes start the agent with `docker exec --env-file`
  inside a container; the host token lives in a root-owned file. No change needed there.
- The standalone VM agent and the coding agent run as the same user on Instant
  (`apps/api/Dockerfile.vm-agent-container`, `USER node`).
- `POST /api/nodes/:id/origin-ca-certificate` had no runtime gate; Instant nodes never terminate
  TLS and never call it (rule 51: gate server-side).
- Deferred, tracked in the idea: heartbeat IP/DNS reconcile for Instant nodes (Instant nodes do
  record an IP and backend DNS record today).
- Deferred, tracked in the idea: slot container start-up on a person's own machine (how the slot
  credential is delivered to the slot); see the idea for options.

## Implementation Checklist

- [x] `internal/childenv`: `Filter`, `Environ`, `ClearProcessEnv`, `HardenProcess`
- [x] `main.go` → `protectControlPlaneCredentials` (`main_credentials.go`): clear the credentials
      from the process environment after config load; in standalone mode, mark the process
      non-dumpable. Subprocess test for both modes, each half proven discriminating
- [x] Every explicit child environment built from `childenv.Environ()` / `childenv.Filter()`
- [x] Coverage test: no production code reads `os.Environ()` / `syscall.Environ()` outside
      `internal/childenv`
- [x] One test per child call site through its real entry point, with a liveness assertion. Each
      single guard was reverted once and its test went red; `session_exec.go` and
      `workspace_exec.go` build the environment twice, so both layers were removed together for
      their check. `resourcemon/docker_events.go` and `server/eviction.go` (host docker CLI) have
      their own environment tests too
- [x] Own-machine slots start through `slot-init` (the agent's own init) instead of Docker's
      `--init`, so PID 1 of the workspace container is non-dumpable and holds no credential in its
      environment; checked in real Docker with the slot flags
- [x] Start-up config loading in `loadAgentConfig`, tested through the real entry point
- [x] API: the node heartbeat records no address and no backend DNS for Instant nodes; deployment
      tunnel address backfill unchanged
- [x] API: Origin CA issuance only for `runtime = 'vm'` nodes (fails closed for any other runtime),
      with unit and real-D1 Workers tests and a VM control
- [x] Specialist review (security-auditor, go-specialist, cloudflare-specialist, test-engineer,
      task-completion-validator): all findings addressed or recorded below
- [x] Follow-up recorded in the idea: rotate the callback generation when an Instant chat sleeps
      (changes the sleep/wake round trip, so it goes in its own PR with round-trip tests)
- [ ] Staging: an Instant chat's agent-started process does not see the credential; chat starts,
      answers, sleeps and wakes; heartbeat, message reporting and snapshot still work

## Acceptance Criteria

- [ ] A process started by the coding agent in an Instant chat on staging does not have
      `CALLBACK_TOKEN` in its environment
- [ ] Instant chats still start, answer a prompt, sleep and wake on staging
- [ ] Node heartbeat, message reporting and snapshots still work on staging
- [x] Every child spawn site has a discriminating test
- [x] Origin CA issuance refused for Instant nodes, still issued for VM nodes

## References

- `.claude/rules/34-vm-agent-callback-auth.md`, `.claude/rules/51-server-side-node-class-gates.md`,
  `.claude/rules/61-guards-must-cover-every-runtime.md`, `.claude/rules/54-vm-agent-rollout-compatibility.md`
