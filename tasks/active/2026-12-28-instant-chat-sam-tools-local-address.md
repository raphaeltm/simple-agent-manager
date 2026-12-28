# Instant chats: route SAM tools through a local address (no SAM tools token in the container)

Status: active
Branch: sam/build-instant-chat-slice-9khmm9
Idea: 01MAXAHEFM7GTP8V7VBYKQZ26A (private: evidence, platform facts, design detail)

## Problem

In an Instant (Cloudflare container) chat, the coding agent and the standalone
vm-agent run in one container as the same OS user, so any SAM tools credential the
vm-agent holds is reachable by the coding agent. This is the Instant slice of the
same work already shipped for rented VMs (#3329) and own Linux machines (#3336):
the coding agent must call SAM tools through a trusted side that holds the token and
adds it to each request, so the agent never holds the SAM tools token itself.

For Instant there is no second OS user or second machine to hold the token, so the
trusted side is placed OUTSIDE the container: the container's SAM tools traffic is
routed, by Cloudflare container outbound HTTP interception, to a Worker handler that
attaches the token and forwards the call to the SAM MCP route in-process. The coding
agent receives only a token-less local address.

## Approach

- The coding agent's SAM MCP server URL becomes a token-less local address
  (`http://sam-tools.internal/s/<agentSessionId>/mcp`); no Authorization header and
  no token are delivered into the container for these chats.
- A Worker `OutboundHandler` (a `WorkerEntrypoint`, alongside the already-exported
  `ContainerProxy` from `@cloudflare/containers`) receives the intercepted request,
  resolves the token for the container from its per-instance identity, attaches
  `Authorization`, and calls the SAM MCP route in-process.
- The handler validates the session id in the address against the sessions its own
  container owns (from per-instance props) and refuses anything else with the same
  non-disclosing not-found.
- vm-agent accepts this internal `http://` host as a local SAM tools entry behind a
  new agent-capability flag, so older agent images keep the current direct path.
- A typed admin setting is the way back (kill switch); the new path is ON by default
  for new container starts and wakes.

## Checklist

### Platform / spike first
- [ ] Platform facts recorded (idea): availability, limits (plain-HTTP only at our
      compat date, 100 MiB outbound body), cost per call. (done on idea)
- [ ] Minimal kill-switched interception deployed to staging and verified on one real
      Instant chat (token attached outside; per-instance isolation; fails closed with
      no intercept) BEFORE building the MCP routing on top. Report result.

### Control plane
- [ ] Instant MCP entry resolution emits the token-less local address and omits the
      token from the session body for these chats (capability + switch on).
- [ ] `OutboundHandler` WorkerEntrypoint: resolve the container's token from its
      per-instance props, attach Authorization, call the MCP route in-process.
- [ ] Session-id-in-address validated against the container's own sessions; foreign
      session refused with non-disclosing not-found.
- [ ] Register interception at every container start and on Durable Object rebuild
      while the container runs; never rely on it surviving. No interception -> SAM
      tools withheld (never fall back to delivering a token).
- [ ] Forward only the MCP paths (`/mcp`, `/mcp/webhook-claims/...`); strip response
      credentials; manual redirect; always check the host.
- [ ] Per-isolate caching only for values stable between rotations (cannot outlive a
      credential-generation rotation).
- [ ] Typed admin setting (kill switch); ON by default for new starts/wakes; a
      tracked task to remove the switch; a test in the OFF configuration.

### vm-agent
- [ ] Accept the internal `http://` host as a local SAM tools entry
      (`normalizeMcpServers`, `acp.SamMcpEntryIsLocal`) behind a new
      `agentCapabilities()` flag. Old images without the flag keep the current path.
- [ ] Coordinate `acp/session_host_sam_tools.go` with task 01MAYEXBFEZGFWHHN99M8QQCBD
      (edits it first); do not touch it until they confirm.

### Tests
- [ ] Attack test: a container naming a foreign session gets nothing; owner control
      passes; deleting the check fails the attack test.
- [ ] Interception registered before any session work; fails closed with no intercept.
- [ ] Rollout: old agent image (no capability) keeps the current path; new image gets
      the token-less path. Kill-switch OFF path tested.
- [ ] vm-agent: internal http host accepted only with the capability; rejected
      otherwise; loopback + own-Linux stand-in branches unchanged.

### Docs
- [ ] Update security docs: state plainly that this removes the SAM tools token from
      the Instant container, and that the coding agent can still read its own state
      (which holds the workspace callback token) — so one credential is removed, not
      all. (The same-mechanism follow-up for the callback token is sized on the idea
      only, not built here.)

## Acceptance criteria

- On a real Instant chat on staging, SAM tools work end-to-end with ZERO SAM tools
  token present in the container (agent state db, files, env, args, config —
  presence-checked), across sleep/wake, container replacement, and a Durable Object
  rebuild while the container runs, and for the webhook-claim path, each unattended.
- Benchmarks (hop cost; small call, large answer, held call, parallel chats) recorded
  beside the existing numbers on the idea.
- Round-trips per SAM tools call before/after stated (rule 60).

## Lifecycle verification (live, staging)

- [ ] sleep + wake under a running chat -> next SAM tools call works unattended
- [ ] container replacement -> next call works
- [ ] Durable Object rebuild while the container runs -> next call works
- [ ] webhook-claim path works under the same address
