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

- [x] `internal/mcptoken`: rotation request, classification and retry loop shared by the slot agent
      and the machine service; server uses it (no behaviour change)
- [x] samtools: listen at a given port inside a namespace
- [x] Slot record: per-session SAM tools state (endpoint, token, stand-in, port)
- [x] Machine: intercept session create/start, open listener, rewrite SAM entry (withhold on failure)
- [x] Machine: open listeners when a slot container starts, before the metadata route
- [x] Machine: reopen listeners for adopted running slots after a service restart
- [x] Machine: close listeners on stop/remove
- [x] Broker: swap stand-in for real token on MCP renewal, store renewed token, answer with stand-in
- [x] Machine: rotate real tokens on restart/rebuild before forwarding
- [x] Slot agent: skip rotation and the idle restart for an entry proxied by a local trusted side
- [x] Tests: rewrite, withhold, broker swap, rotation, reopen on start/adopt, old-slot compatibility
- [x] Benchmark: proxy overhead on the machine path
- [x] Docs: security architecture (own machines)
- [x] Backlog file for idea 01MAXT4BZ6WR7BMZGYC56W2KDM (sleep returns 500 on a cancelled claim)
- [x] Review fixes: a stopped chat's listener closes and reopens on resume (stop/resume need the
      management token); a refused delivery is undone, a lost answer is not, a retry of the same
      token keeps its stand-in; the listener refuses relayed requests; one listener that cannot reopen
      leaves the others alone; reopen paths re-check the namespace; the broker logs unanswered calls
- [x] Slot agent: a stand-in at a local address gets the address with no token and `SAM_MCP_URL`,
      counts as proxied (no renewal restart); a loopback control plane with a real token stays direct
- [x] Live proof on the GCP test machine (staging): chat uses SAM tools with no token in the slot;
      machine service restart and slot restart under a running chat keep SAM tools working

## Conditions from the #3328 owner and the coordinator (2026-12-28)

- [x] Broker swap looks the stand-in up only in the record of the slot that authenticated the call,
      compared in constant time; a stand-in of another slot is refused (attack test + owner control).
- [x] Stand-ins are random (32 bytes) per slot and per session, and new on every delivery of a new
      token to the session (SAM retrying the same token keeps it, so the slot's copy still matches). Decision: a renewal or rotation keeps the chat's stand-in, because the slot learns a
      stand-in only on delivery; a stand-in that changed on renewal would lock the chat out of
      renewal whenever the broker's answer was lost. The stand-in is not a credential (listener
      overwrites Authorization, never forwards it, SAM refuses it), so keeping it costs nothing.
- [x] The listener always replaces any client Authorization with the real token; the stand-in is never
      sent upstream (machine tests); the control plane refuses a stand-in presented directly (checked in
      the live proof).
- [x] The renewal reply to the slot carries only the chat's stand-in, never a real token; the successor
      stays in the private record. PR states what a chat gains by calling the broker's renewal itself.
- [x] The slot record file is root-only and outside every directory a slot container mounts; nothing the
      machine sends to a slot echoes the new field (checked on the real machine in the live proof).
- [x] A record written by an older service (no new field) means "not proxied, behave as today" and is
      never wiped (rule 73): tests with and without the field.
- [x] A renewal through the broker that carries a real (pre-update) token works exactly as today.
- [x] Live proof: after a machine-service restart and after a slot restart the chat's next SAM tool call
      works unattended; no real token in the slot's state.db, environment or agent config (presence only).

## Evidence

- Machine tests (`internal/machine/sam_tools_test.go`), slot-agent tests
  (`internal/server/workspace_mcp_token_held_outside_test.go`); `go test -race ./internal/...` green.
- Discrimination (each guard reverted once): broker stand-in routing → BrokerRenews + BrokerRefuses red;
  restart rotation → ARestartRotates red; start hook → ListenersComeBackAtTheirAddress red; keep()
  reopen → ListenersComeBackAfterTheServiceRestarts red; namespace re-check → AreWithheld red; slot
  rotation skip → SkipsATokenHeld red; same-token renewal → RenewedOutside red.
- Review-round discrimination: oversized broker answer → BrokerRefusesAnAnswerLonger red; stopped
  chats skipped at the next check → AStoppedChatsSamToolsComeBack red; resume reopen → same test red;
  stale stop guard → AStopDoesNotEndANewerDelivery red; undo on refusal → ARefusedDelivery red; retry
  keeps stand-in → ARetriedDelivery red; lost answer not undone → ADeliveryWhoseAnswerWasLost red;
  management token on resume → StopAndResumeNeed red; relayed headers → ProxyRefusesWhatAnMcpClient
  red; acp local-entry branch → AnEntryAlreadyProxiedOutside red.
- Deferred (LOW): per-listener connection limit (`tasks/backlog/2026-12-28-sam-tools-listener-limits.md`):
  the listener streams bodies without buffering, and a slot can already load the root service through
  its broker socket, so the limit is hardening, not a fix. Rotation shares one budget across a
  workspace's chats (same file).
- Benchmark (`BenchmarkSlotSamToolsCall`, 8 cores, local TLS stand-in for SAM): small call 97 µs
  direct vs 220 µs through the listener (+~125 µs, identical to slice (a)'s 222 µs, so the per-request
  record read costs nothing measurable); 256 KiB request 311 µs vs 509 µs; 16 chats in 4 slots in
  parallel ~29k calls/s through listeners. A real call to the control plane adds tens of ms.
- Old slot agents accept `http://127.0.0.1:<port>` entries (`normalizeMcpServers`, unchanged); an
  old agent restarts an idle agent once on a same-stand-in renewal and gets SAM's refusal when it tries
  to rotate a stand-in after a restart; both are harmless because the machine service already rotated.

- Validator re-run MEDIUM: the slot agent's relay refusal read only in-memory chat entries, empty after
  the agent restarts until a chat is used, while the machine service has already reopened the listener.
  `isSamToolsProxyPort` now reads persisted entries too (6b397c351);
  `TestRelaysRefuseAMachineListenerAfterTheAgentRestarts` goes red when persisted entries are ignored.
- Live proof (staging `sammy.party`, a GCP test VM joined as an own machine, Claude chats pinned to it;
  runs on 626bfa88a and 6b397c351):
  - The chat called get_instructions successfully; `SAM_MCP_URL=http://127.0.0.1:<port>/mcp`, and
    `SAM_MCP_TOKEN` is absent from its environment.
  - `/opt/sam/state` 700, `slots` 700, the record 600, all root; not mounted into the slot or its
    inner Docker.
  - Real token (presence only, by length and hash prefix): 0 matches in the ~58,600 files the slot
    sees (its whole root including mounts, so its state.db and agent config), 0 in mount sources, 0
    in process environments and 0 in command lines of the slot's processes. The stand-in appears only
    in the slot agent's state.db and in no process environment.
  - Stand-in presented straight to SAM: 401. tools/list through the listener inside the slot: 200.
    Nothing listens on the port in the machine's own network.
  - Real port-forward route (`port-access` then `ws-<id>--<port>`): 403 "reserved" for the listener
    port; 200 for a control server on port 3000 in the same slot. Again after the slot restarted,
    before the chat was used again.
  - `systemctl restart sam-machine.service` and `docker restart` of the slot under the running chat:
    the listener is back at its port, and the next get_instructions succeeds unattended.
  - Not exercised live: a SAM workspace restart or rebuild (token rotation) and a broker renewal;
    both are covered by machine tests (`TestARestartRotatesTheKeptTokensBeforeTheSlotHearsOfIt`,
    `TestBrokerRenewsAStandInWithTheRealTokenAndKeepsTheRenewedOne`). An owner-run tunnel that
    forwards to the port by hand is out of reach of any SAM-side check (documented).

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
