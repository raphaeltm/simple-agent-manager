# SAM tools through a local address on own Linux machines

## Problem

Slice (b) of idea `01MAXAHEFM7GTP8V7VBYKQZ26A` (Raphaël's decision): the coding agent calls a
local address for SAM tools and holds no SAM credential; the trusted side adds it per request. On
a person's own Linux machine the trusted side is the root machine service (`vm-agent machine run`),
not the workspace's slot. Slice (a) (rented VMs, #3329) is merged. Slices (c) Instant and (d) own
Macs follow in their own PRs.

## Research findings

- The control plane delivers SAM's MCP entry (URL + token) in two node calls only:
  `POST /workspaces/:id/agent-sessions` and `POST /workspaces/:id/agent-sessions/:sid/start`
  (`apps/api/src/services/node-agent.ts`). On an own machine both pass through the machine
  service's catch-all `server.proxy()` (`internal/machine/server.go`).
- The slot's agent accepts `http://127.0.0.1:<port>` MCP URLs (`normalizeMcpServers`) and treats an
  entry with an empty or non-SAM token as a plain server, so no slot change is needed for it to use
  a local address. Its own proxy stays off in standalone mode (`server/sam_tools.go`).
- The slot renews SAM MCP tokens through the machine's broker (`renewWorkspaceToken`,
  `internal/machine/broker.go`), keyed by the token it holds. Renewal works on own Linux today
  (container slots are shielded), so it must keep working.
- A restart/rebuild rotates the workspace callback generation; the slot then rotates each session's
  MCP token directly with the control plane (`workspace_mcp_token_rotation.go`). The restart body
  (with the new callback token) passes through the machine service (`restartWorkspace`).
- The slot container starts with `--restart no`; only `containerLauncher.Start` starts it, and the
  slot's agent waits for the metadata route that Start adds before it runs anything
  (`awaitMetadataBlock`). Listeners opened just before that route exist before any chat resumes.
- Slots outlive the machine service: after a service restart or update it adopts running slots.
- The slot record (`Slot`, persisted privately by the machine service) already holds the slot
  secret and the workspace callback token.

## Design

- The machine service intercepts the two session calls (after `managed()` auth). For SAM's own
  entry it opens a samtools listener inside the slot's network namespace (setns, as root), keeps
  the real endpoint and token in the slot record, and forwards the entry as
  `{url: http://127.0.0.1:<port>/mcp, token: <random stand-in>}`.
- The stand-in only lets the broker recognise the session: on an MCP renewal through the broker it
  is swapped for the real token, and a renewed token in the answer is stored and replaced by the
  stand-in again. The slot's renewal scheduling, backoff and reporting stay as they are.
- On restart/rebuild the machine service rotates the real tokens with the new callback token before
  passing the restart on (shared rotation client, `internal/mcptoken`). The slot skips rotating an
  entry that a local trusted side proxies.
- Listeners are reopened at their recorded ports whenever the slot container starts (before the
  metadata route) and when the service adopts running slots after its own restart.
- Fail closed: a listener that cannot be opened safely withholds SAM's entry (as in slice (a)).
  Launchers without a private slot network (own Macs) keep the current behaviour until slice (d).

## Checklist

- [ ] `internal/mcptoken`: rotation request, classification and retry loop shared by the slot agent
      and the machine service; server uses it (no behaviour change)
- [ ] samtools: listen at a given port inside a namespace
- [ ] Slot record: per-session SAM tools state (endpoint, token, stand-in, port)
- [ ] Machine: intercept session create/start, open listener, rewrite SAM entry (withhold on failure)
- [ ] Machine: open listeners when a slot container starts, before the metadata route
- [ ] Machine: reopen listeners for adopted running slots after a service restart
- [ ] Machine: close listeners on stop/remove
- [ ] Broker: swap stand-in for real token on MCP renewal, store renewed token, answer with stand-in
- [ ] Machine: rotate real tokens on restart/rebuild before forwarding
- [ ] Slot agent: skip rotation and the idle restart for an entry proxied by a local trusted side
- [ ] Tests: rewrite, withhold, broker swap, rotation, reopen on start/adopt, old-slot compatibility
- [ ] Benchmark: proxy overhead on the machine path
- [ ] Docs: security architecture (own machines)
- [ ] Backlog file for idea 01MAXT4BZ6WR7BMZGYC56W2KDM (sleep returns 500 on a cancelled claim)
- [ ] Live proof on the GCP test machine (staging): chat uses SAM tools with no token in the slot;
      machine service restart and slot restart under a running chat keep SAM tools working

## Conditions from the #3328 owner and the coordinator (2026-12-28)

- [ ] Broker swap looks the stand-in up only in the record of the slot that authenticated the call,
      compared in constant time; a stand-in of another slot is refused (attack test + owner control).
- [ ] Stand-ins are random per slot, per session and per renewal/rotation.
- [ ] The listener always replaces any client Authorization with the real token; the stand-in is never
      sent upstream; the control plane refuses a stand-in presented directly (attack + owner control).
- [ ] The renewal reply to the slot carries only a fresh stand-in, never a real token; the successor
      stays in the private record. PR states what a chat gains by calling the broker's renewal itself.
- [ ] The slot record file is root-only and outside every directory a slot container mounts; nothing the
      machine sends to a slot echoes the new field (checked on the real machine in the live proof).
- [ ] A record written by an older service (no new field) means "not proxied, behave as today" and is
      never wiped (rule 73): tests with and without the field.
- [ ] A renewal through the broker that carries a real (pre-update) token works exactly as today.
- [ ] Live proof: after a machine-service restart and after a slot restart the chat's next SAM tool call
      works unattended; no real token in the slot's state.db, environment or agent config (presence only).

## Acceptance criteria

- A chat on an own Linux machine reaches SAM tools; nothing in the slot (agent env, args, config
  files, the slot's state database) holds the SAM MCP token.
- Renewal through the broker still renews the session's token; restart/rebuild still rotates it.
- A machine service restart and a slot restart under a running chat keep SAM tools working.
- Older slot agents (started before the update) keep working with rewritten sessions.
- Own Macs and Instant are unchanged.

## References

- Idea `01MAXAHEFM7GTP8V7VBYKQZ26A`; slice (a) `tasks/archive/2026-12-28-local-sam-tools-proxy.md`
- `.claude/rules/54-vm-agent-rollout-compatibility.md`, `.claude/rules/61-guards-must-cover-every-runtime.md`,
  `.claude/rules/71-request-context-must-not-outlive-its-request.md`
