# Local SAM tools proxy: the coding agent holds no SAM tools token (slice a: rented VMs)

SAM task: 01MAXAJDX71BN0KBAC5SD3SJ5V. Idea: 01MAXAHEFM7GTP8V7VBYKQZ26A (decision, design note, history).

## Problem

The VM agent writes the SAM tools (sam-mcp) token into the coding agent's MCP configuration
(`packages/vm-agent/internal/acp/mcp_servers.go`, `httpHeaders()`; Codex also gets it as
`SAM_MCP_TOKEN` in its environment). Anything that can get the coding agent to print its
configuration or environment can carry the token off the machine. Renewal (#3319, #3322) also has
to restart the idle coding agent so it loads the successor.

Decision (Raphaël, 2026-12-28): the coding agent calls a local address for SAM tools and holds no
SAM tools credential. The trusted side holds the token, adds it to each request and forwards to
the control plane. Same design on every runtime, shipped in slices: (a) rented VMs, (b) own Linux,
(c) Instant, (d) own Macs. This file covers slice (a).

## Research findings

- Control plane builds the sam-mcp entry in one place (`apps/api/src/services/mcp-connection-resolution.ts`,
  `buildSamMcpEntry`) and sends it in the agent-session body. No control-plane change is needed for (a).
- VM agent: `server/mcp_servers.go` normalizes, persists (root-only SQLite) and registers entries;
  every agent-facing consumer reads `acp.SessionHost.mcpServers()`: ACP NewSession/LoadSession
  (`session_host_handshake.go`), Codex config.toml + env (`session_host_agent_config.go`,
  `codex_config.go`), Vibe config.toml.
- SAM `/mcp` is POST-only JSON; GET/DELETE answer 405 (`apps/api/src/routes/mcp/index.ts`). Webhook
  claims are under `/mcp/webhook-claims/:id`. A reverse proxy with FlushInterval -1 and request
  context cancellation covers streamed responses and cancellation.
- A root process can open a listener inside another network namespace (setns, listen, setns back);
  only that namespace can reach it. Verified locally with a prototype (inside: 200, host: refused).
- Port exposure: workspace port URLs, `expose_port` and local-forward all go through
  `server/ports_proxy.go` / `server/local_forward.go`, which call `isOwnListenerTarget`
  (`server/proxy_guard.go`). In container mode they target the container bridge IP, which a
  127.0.0.1-bound socket never accepts; in standalone mode they target 127.0.0.1. Extend the guard
  to refuse the proxy's listener ports by identity.
- Renewal (`server/workspace_mcp_token_renewal.go`, `restartIdleAgentForRenewedToken`) restarts the
  idle agent after installing a renewed token; a proxied agent does not need that.
- SAM's default devcontainer is privileged (`bootstrap.go`). A privileged container can deliberately
  escape to the host. The proxy removes the token from everything the agent can print or be talked
  into sending; it does not stop a deliberate escape. Not changed here (coordinator takes it to Raphaël).
- Out of scope: Codex in SAM provider mode receives the workspace callback token as its AI-proxy key.

## Implementation checklist

- [x] `internal/samtools`: reverse proxy (adds Authorization from a per-request token lookup,
      forwards `/mcp` and `/mcp/*` only, Host check, refuses requests with an Origin header,
      upstream keepalive transport) and listener opening inside a container netns (Linux) or on loopback
- [x] SessionHost: open the chat's listener at agent start; agent-facing MCP list replaces the sam-mcp
      URL with the local URL and an empty token; close on host stop; reopen when the container changes
- [x] Codex/Vibe/ACP consume the agent-facing list; Codex no longer requires a sam-mcp bearer token when proxied
- [x] Fallback: if the listener cannot open, start without SAM tools (withheld); for every other failure use
      today's direct config. Either way record a warning naming the one condition through the node error
      reporter (platform_errors), and never treat a direct-config chat as proxied (renewal restart path).
      Rule 42: backlog task to switch to fail-closed, referenced next to the branch; test named as temporary
- [x] Renewal: proxied running agent -> no restart after a renewal
- [x] Port guard: workspace port proxy and local forward refuse a SAM tools listener port by identity
- [x] Kill switch config field (default on), env-configurable
- [x] Docs: security.md token model; what the proxy does and does not protect
- [x] Review fixes (go-specialist, security-auditor, doc-sync): listener failure withholds SAM tools instead of
      handing over the token; host-network container refused (`container_shares_host_network`, own namespace
      read once at startup); namespace identity checked on the descriptor setns enters (`ErrNamespaceChanged`);
      endpoint checked before listening (`endpoint_not_https`); Suspend closes the listener; relay guard reads
      the port without the start lock; setns on a dedicated goroutine; HTTP/2 pings; idle and inspect timeouts
      env-configurable (`SAM_TOOLS_PROXY_IDLE_TIMEOUT`, `SAM_TOOLS_PROXY_INSPECT_TIMEOUT`); proxy logs carry
      workspace and session
- [x] `SAM_MCP_URL` in the agent's environment when proxied; webhook claim instructions (API text, tool
      description, docs) redeem through it with no Authorization header
- [x] CI runs the namespace tests as root (`SAM_REQUIRE_ROOT_TESTS=1` fails instead of skipping)
- [x] Benchmark harness + before/after numbers on a staging rented VM (`internal/samtools/proxy_bench_test.go`, numbers in PR #3329 and idea `01MAXAHEFM7GTP8V7VBYKQZ26A`)

## Local test evidence (2026-12-28)

- `internal/samtools/proxy_test.go`: forwarding with token, renewed token, webhook-claims path, refusals
  (Origin, foreign Host, path outside `/mcp`, dot/encoded/empty segments), 503 without token, https-only
  upstream, SSE streaming, cancellation, close. Each guard deleted once: its test went red.
- `internal/samtools/netns_linux_test.go` (root, `go test -exec sudo`): listener in a real network namespace
  is refused from the host and reached from inside; Confirm catches a replaced or stopped container.
- `internal/acp/session_host_sam_tools_test.go`: through `startSelectedAgent` with a fake devcontainer
  (fake docker) and a fake TLS SAM endpoint: agent gets local URL, no header, no token in env; call reaches
  SAM with token; renewal without restart; restart keeps listener, Stop closes it; Codex config without
  token (direct control); fallback per reason recorded via the error reporter (a recording reporter in the
  test; production's reporter writes platform_errors);
  fallback restart not proxied; disabled / no SAM entry opens nothing. Root-only
  `session_host_sam_tools_linux_test.go`: rebuilt container (new namespace) gets a new listener.
  `session_host_sam_tools_paths_test.go`: RestoreAgent (wake, VM agent restart) and the monitor restart after
  a stop both keep a live listener at the configured port, and the relay guard's port equals the agent's;
  Vibe config and the real `docker exec` arguments and env file carry no token (direct controls); a
  container that changed during open closes the listener (`container_changed_during_open`), a failed check
  is `container_namespace_unresolved`.
  Each wiring change reverted once: its test went red (validator round 2: port+1, Vibe list, Confirm call,
  reason classification, address variable at start).
- `internal/server/sam_tools_test.go`: port URL and local forward refuse a chat's listener port (no request
  reaches SAM), with dev-port and other-workspace controls; proxied renewal never restarts or reports;
  standalone runtimes are not enabled. Each guard deleted once: its test went red.
- Lifecycle: every agent start (first start, crash recovery, credential rotation, renewal restart, wake,
  VM agent restart restoring sessions) goes through `startAgentWithSessionMode`, the only caller of
  `startAgentProcess`, which calls `prepareSamToolsProxy` first.

- Review-fix round: withheld start (no entry, no address variable, no token), `SAM_MCP_URL` only when
  proxied, Suspend closes the listener, port getter does not wait for a start, host network refused,
  endpoint_not_https and unreadable own namespace fall back with their reasons, stale namespace identity
  refused before setns (non-root), config tunables load. Root tests (sudo): old listener refuses
  connections in the first container after a rebuild, new one accepts in the second. Mutation run
  (`.tmp/mutate-samtools.py`): each of 10 new guards removed once, its test went red.

## Acceptance criteria

- [x] Agent config, environment and process arguments contain no sam-mcp token on a rented VM (presence test, never the value; staging, PR #3329 video)
- [x] SAM tool calls work through the proxy end to end on a staging rented VM (Claude Code and Codex; staging, PR #3329 video)
- [x] Renewal swaps the token without restarting a proxied agent (local tests)
- [x] A port-exposure request for the proxy port is refused; an ordinary port still works (local tests)
- [x] Listener comes back after agent process restart, suspend/resume and sleep/wake, and config names the live port (local tests; suspend/resume and sleep/wake live on staging). A VM agent restart on a rented VM ends running chats today with or without this change (`tasks/backlog/2026-12-28-vm-agent-restart-ends-running-chats.md`), so the next agent start was shown through wake
- [x] Fallback is recorded in stored data and the chat is never treated as proxied (local tests)
- [x] Benchmark numbers (p50/p95/p99 small calls, large payloads, parallel chats, VM agent CPU/memory) in PR and idea

## References

- `.claude/rules/54-vm-agent-rollout-compatibility.md`, `.claude/rules/61-guards-must-cover-every-runtime.md`,
  `.claude/rules/42-no-untracked-degrading-placeholders.md`, `.claude/rules/74-proxy-signals-must-match-the-condition.md`
- `tasks/archive/2026-03-07-agent-platform-awareness-mcp.md`
- PRs #3319, #3322, #3328
