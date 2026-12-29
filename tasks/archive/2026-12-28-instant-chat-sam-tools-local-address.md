# Instant chats: route SAM tools through a local address (no SAM tools token in the container)

Status: archived with PR #3348; the last staging turn is recorded in the PR
Branch: sam/take-over-finish-task-99ccvk (PR #3348; now finished by task 01MAZ06R5Z65NSS9BBK4PN3HED, which also pushes to sam/take-over-finish-draft-pn3hed)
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
- A static `VmAgentContainer.outboundByHost` handler (run by the library's exported
  `ContainerProxy` entrypoint) receives the intercepted request with the platform's
  container id, and calls that container's Durable Object, which holds the token in
  its storage, attaches `Authorization`, and forwards through the Worker's loopback
  binding (`ctx.exports.default`). A network fetch to `api.<BASE_DOMAIN>` would fail:
  a Worker route cannot be the target of a same-zone fetch.
- The Durable Object validates the session id in the address against the session it
  recorded and refuses anything else with the same non-disclosing not-found.
- vm-agent accepts this internal `http://` host as a local SAM tools entry behind a
  new agent-capability flag, so older agent images keep the current direct path.
- A typed admin setting is the way back (kill switch); the new path is ON by default
  for new container starts and wakes.

## Checklist

### Platform / spike first

- [x] Platform facts recorded (idea): availability, limits (plain-HTTP only at our
      compat date, 100 MiB outbound body), cost per call. (done on idea)
- [x] Minimal kill-switched interception deployed to staging and verified on one real
      Instant chat (token attached outside; per-instance isolation; fails closed with
      no intercept) BEFORE building the MCP routing on top. Report result.
      The order was not kept: the routing was already written when the first exercise ran, and that
      exercise proved only that the call reached the right container's Durable Object. The token
      attached outside and "no intercept, no answer" were proven on e21983144 (see the log).

### Control plane

- [x] Instant MCP entry resolution emits the token-less local address and omits the
      token from the session body for these chats (capability + switch on).
- [x] Outbound handler -> container Durable Object: token from DO storage, attach
      Authorization, forward through the loopback binding (fixed in 0b35f132f).
- [x] Session-id-in-address validated against the container's own sessions; foreign
      session refused with non-disclosing not-found.
- [x] Register interception at every container start and on Durable Object rebuild
      while the container runs; never rely on it surviving. No interception -> SAM
      tools withheld (never fall back to delivering a token). The Container SDK does it once the
      class carries `outboundByHost`; tested with the installed SDK and the exported class in
      `apps/api/tests/unit/durable-objects/vm-agent-container-interception.test.ts`.
- [x] Forward only the MCP paths (`/mcp`, `/mcp/webhook-claims/...`); strip response
      credentials; manual redirect; always check the host.
- [x] (no caching added) Per-isolate caching only for values stable between rotations (cannot outlive a
      credential-generation rotation).
- [x] Typed admin setting (kill switch); ON by default for new starts/wakes; a
      tracked task to remove the switch; a test in the OFF configuration. The real start path
      with the real setting is covered both ways in
      `apps/api/tests/unit/services/instant-session-sam-tools-address.test.ts`.

- [x] Copy only an allowlist of request headers from the container; everything that says who
      is calling or from where comes from the Durable Object.
- [x] Every path that starts a session in an Instant container uses the address: first start,
      wake, and a session added to the workspace. The Durable Object holds one entry per session.
- [x] The token-bearing entry is delivered only when the setting reads off or the agent answers
      without the capability; a failed check delivers the address.

### vm-agent

- [x] (8c7b6022f) Accept the internal `http://` host as a local SAM tools entry
      (`normalizeMcpServers`, `acp.SamMcpEntryIsLocal`) behind a new
      `agentCapabilities()` flag. Old images without the flag keep the current path.
- [x] Coordinate `acp/session_host_sam_tools.go` with task 01MAYEXBFEZGFWHHN99M8QQCBD
      (edits it first). The branch carried PR #3340's head for a while; since 72b8d7631 it
      carries only its own Instant-only helper (`withSamToolsHostUnproxied`), so neither
      PR waits for the other.

### Tests

- [x] Attack test: a container naming a foreign session gets nothing; owner control
      passes; deleting the check fails the attack test.
- [x] Interception registered before any session work (the test above: before the container
      starts); fails closed with no intercept (live on staging2, e21983144).
- [x] Rollout: old agent image (no capability) keeps the current path; new image gets
      the token-less path. Kill-switch OFF path tested (start, added session, wake).
- [x] vm-agent: internal http host accepted only with the capability; rejected
      otherwise; loopback + own-Linux stand-in branches unchanged.

- [x] The forward runs through the runtime's own loopback binding in a test on real workerd
      (`tests/workers/sam-tools-loopback-workerd.test.ts`): owner served, foreign session
      refused, only allowlisted headers arrive. Both cases fail with the old type check.

### Docs

- [x] Update security docs: state plainly that this removes the SAM tools token from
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

- [x] sleep + wake under a running chat -> next SAM tools call works unattended
- [x] container replacement -> next call works. Shown through the resume route the web app uses, not
      unattended: a prompt sent straight after a crash is refused by the known fault on main
      (`tasks/backlog/2026-12-29-instant-recovery-refuses-prompts-as-dead-target.md`). PR #3362 has since
      fixed that on main and is merged here; the PR body has the live result with a prompt straight after.
- [x] Durable Object rebuild while the container runs -> next call works
- [x] webhook-claim path works under the same address. Shown: SAM itself answered for an unknown claim
      id, so the path and the sign-in work. No real claim was redeemed.

Notes:

- Round trips per SAM tools call. Before: one request from the container to `/mcp`. Now: the same,
  plus one Durable Object call, one storage read and one loopback request. Per first start: one
  settings read, one capability check of the agent, one call that records the token. Per added
  session: one settings read, one call asking whether a token is held, the capability check only if
  none is, one call that records the token. A wake adds one settings read and storage only.
- Undoing it: the setting stops new starts, wakes and added sessions from using the address. It does
  not remove the interception itself, which the class registers whatever the setting says; if that
  registration ever failed, Instant containers would not start and the way back is a revert.
- Token renewal for Instant chats is a follow-up: idea 01MAVHBM66HWR2MZ2EZGP0MKH1.
- Token lifetime: the token idles out after 8 hours unused and ends 24 hours after it was issued.
  Nothing renews it for Instant, on main as here; a wake issues a new one. In a chat awake for longer
  each call fails with the reason and what to do (`SAM_TOOLS_SIGN_IN_ENDED`), and the Durable Object
  logs `sign_in_refused`. This replaces the warning the VM agent recorded, which it can no longer
  give because it does not hold the token. Covered by a test with the real MCP client, not live.
- Just after a deploy a running container's Durable Object still runs the earlier Worker version. An
  added session then uses the answer of the container's agent (`olderObjectCannotAnswer`).
- Triggers and schedules start a rented-VM chat even with an Instant profile (item 1 of
  `tasks/backlog/2026-11-16-staging2-observations-during-inbox-e.md`), so an Instant chat started
  that way cannot be shown. A dispatched task with nobody in the chat uses the same launch code.

## Staging log

- 2026-12-28 22:04-22:22Z, `staging`, commit 1dc148c12, first exercise: not passed. Interception
  reached the right container's Durable Object, and a foreign session was refused, but every
  permitted call was refused too (`no_loopback`, 404, fail closed). Cause: `samToolsLoopbackFrom`
  accepted only `typeof 'object'`, while the runtime's `ctx.exports.default` is callable
  (`'function'`); the unit test used a plain object. Fixed, with a test on real workerd.
  Next: repeat the same exercise on the fixed head before any lifecycle or benchmark work. Use an
  exact token comparison for the presence check, and run it in every chat.
- Two refused calls (`malformed_address`) came from the control chat, where the setting was off.
  Caller found: that chat's own coding agent ran `curl` twice against the host, after reading its
  name in the test prompt. The platform's request record shows no credential on either call, and
  nothing in the image calls the host. The repeat keeps the name out of the control prompt.
- `samToolsLoopbackFrom` made the same kind of type assumption about `ctx.exports` itself. It now
  checks only for a callable `fetch`. No other type check on this path depends on what kind of
  value the runtime hands out.
- The runtime cannot drop a registered host, so the repeat proves "no registration, no answer" with
  a throwaway build that differs from the head only by the registration import.
- 2026-12-29 00:31-01:30Z, `staging2`, commit e21983144, repeat: five points proven, one still open.
  - Without this host's registration (throwaway build, only the import removed), the agent held the
    internal address and its call failed closed (`ENOTFOUND`); no request for the host was logged.
  - With the real head, two chats in the same run: own session id 200, the other chat's id 404
    (`foreign_session`), own id 200 again. The logged container name was each chat's own node.
  - Header allowlist: a call carrying forwarding, origin, cookie and made-up headers reached the API
    with only `accept`, `content-type`, `mcp-protocol-version` and SAM's own `authorization`.
  - The setting-off control chat made no call to the host.
  - OPEN: the exact token comparison over command lines, environments and files returned in no chat.
    The test script stalled inside the container, cause not proven (settled in the 02:44Z run below). By shape only, the VM agent's
    store held a stand-in and no real token in every setting-on chat, and a real token in the control.
  - The VM agent also tried to renew the stand-in (`mcp-token/renew`, 404). Calls kept working. Fixed:
    the agent no longer asks SAM to renew an internal-address entry.
  - Found on the way: `tasks/backlog/2026-12-29-instant-stop-hangs-behind-recovery-start.md`.
- 2026-12-29 02:44-03:18Z, `staging2`, commit 932c6b2ac: token search, idle sleep and wake proven.
  - The exact token comparison ran to the end over all nine places in both setting-on chats and found
    nothing. In the setting-off control the same search found the token.
  - Idle sleep, then the next prompt: a new container, and its first SAM tools call answered 200
    unattended. An Instant chat started as a dispatched task, with nobody in it, also worked.
  - NOT shown: the Durable Object rebuild (after the redeploy the object was still on the earlier
    version when it was called), and the benchmark (time ran out).
  - A requested sleep twice failed with 409 or 500, and one chat could not be prompted afterwards. Neither
    path is touched by this branch. Causes, reproduced on main's code:
    `tasks/archive/2026-07-21-instant-container-request-timeout-cancellation.md` and
    `tasks/backlog/2026-12-29-instant-recovery-refuses-prompts-as-dead-target.md`.
  - Three earlier request timeouts (01:00Z and 01:23Z) were chat stops during a running turn: SAM waits
    5 s for the stop, and the agent gives a running process 5 s to exit.
  - Save times on both staging installations, 22 to 29 December: grouped by the container's distance
    from the database, this branch's saves take as long as other builds' (near p50 3460 and 3487 ms,
    middle 5553 and 5696 ms, far 11026 and 10896 ms).
- 2026-12-29 04:08-04:46Z, `staging2`: main `32ac6138e`, then this branch at 52f7be270. Not a full pass.
  - Requested sleeps right after a turn fail as often on main as here (4 of 6 on each), so that fault is
    not from this branch. Numbers: `tasks/archive/2026-07-21-instant-container-request-timeout-cancellation.md`.
  - Setting on, 52f7be270: the first chat of both runs had the internal address, the stand-in and no real
    token by the quick check, and its own SAM tools call answered 200.
  - Both runs stopped at the second chat: first because the test's own earlier chats filled the three
    container slots, then because of the known clone race
    (`tasks/archive/2026-12-27-instant-git-token-node-status-race.md`). Neither run was retried.
  - Found on the way: a recovered chat that is then stopped keeps its slot for about 16 minutes. The logs
    show the same open calls on main
    (`tasks/backlog/2026-12-29-instant-recovery-refuses-prompts-as-dead-target.md`).
  - STILL NOT shown on 52f7be270: the Durable Object rebuild with its negative, idle sleep then a prompt,
    the full token search with its negatives, the benchmark, and the setting-off control.
- 2026-12-29 05:44-06:42Z, `staging2`, commit 6b597f728: lifecycle shown, the benchmark not.
  - Two runs. The first was cut off when the testing agent's workspace was replaced, and its result file
    and recording were lost. Its lines below (idle sleep, rebuild, prompt straight after the container
    ended, both searches at the start, the control) come from the testing agent's session record, and the
    rebuild also from Cloudflare's logs, read again afterwards. The second run cleaned up the first one's
    three chats at 06:35Z and showed the replacement; its output is complete.
  - Limits of the token search: it reads what the coding agent's own user may read, in the nine named
    places, in files written since the container started, and it skips cache folders. It lists what it
    could not open: the environments of the VM agent, process 1 and `crun`, `/etc/ssl/private` and
    `/run/crun`. The coding agent runs as the same user, so it could not open them either.
  - Token search over all nine places: 0 found at the start of both setting-on chats, after the idle
    wake, after the Durable Object rebuild and after the container replacement. In the setting-off
    control the same search found the token.
  - Idle sleep: the chat slept by itself after 359 s. The next prompt got a new container, whose own SAM
    tools call answered 200 unattended. The webhook-claim path under the same address was answered by SAM
    (404 for an unknown claim id).
  - Durable Object rebuild: the object moved to the new Worker version while its container kept running
    (same boot id). 152 own calls across the change all answered 200, longest gap 6 s. On the new version
    the other chat's id was still refused (404) and an unregistered host still failed (`ENOTFOUND`).
  - Container ended on purpose, then a prompt at once: refused as `dead_target` before it reached the
    container. That is the known fault on main
    (`tasks/backlog/2026-12-29-instant-recovery-refuses-prompts-as-dead-target.md`), not fixed here. Main fixed it later in PR #3362.
  - Container ended on purpose, then the resume route the web app uses, then a prompt: resume answered 200
    after 11 s, the container was a new one, its own SAM tools call answered 200, and SAM
    answered on the claim path.
  - Benchmark void: most calls got a 500 in the setting-off control too. The likely cause is
    SAM's request counter, not this path (`tasks/backlog/2026-12-29-mcp-rate-counter-fails-fast-calls-in-kv-mode.md`).
    It is repeated with at most one call a second for each chat.
  - Still to do when this file was archived: the benchmark, and the same checks on the PR's last commit.
    Their results are in the PR body and on the idea.
  - Found then: `tasks/backlog/2026-12-29-finished-background-command-keeps-instant-chat-awake.md`.
