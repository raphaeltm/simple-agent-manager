# Scope the workspace session cookie to its host

SAM task `01MAV2EQAN6ZJTH6RNDRQV0WW5`, branch `sam/scope-servers-browser-session-qv0ww5`.

## Problem

The VM agent turns a workspace connection token into a browser session and sets two cookies,
`vm_session_<workspaceId>` and the older unscoped `vm_session`. They were set for the whole base
domain and lived for `SESSION_TTL` (24 h) whatever the token's own lifetime. They should belong to
the one `ws-<id>` hostname that set them and end when the token that created them ends.

## Research findings

- Cookie creation: `packages/vm-agent/internal/auth/session.go` (`SetCookieForWorkspace`, `sessionExpiry`);
  domain was derived in `internal/server/server_constructor.go` from `ControlPlaneURL`.
- Consumers: `workspace_request_auth.go` and `workspace_websocket_auth.go` read the cookie first, then
  Bearer, then `?token=`. The web app sends `?token=` on every agent call (files, git, raw, events,
  ports, agent and boot-log WebSockets) and `useTokenRefresh` refreshes it before expiry, so no SAM
  surface needs the cookie on another hostname; the token is the re-proof path.
- BetterAuth cookies are host-only on `api.` (no cross-subdomain option in `apps/api/src/auth.ts`).
- Worker `routes/workspace-subdomain-proxy.ts` returns agent `Set-Cookie` on workspace hosts (VM and
  Instant paths) and drops every `Set-Cookie` on port hosts; agent redirects on workspace hosts are
  refused (`refuseNodeRedirect`), so a redirect never carries the cookie to the browser.
- Token lifetime: `WORKSPACE_CONNECTION_TOKEN_EXPIRY_MS` (1 h default). Session upper bound stays
  `SESSION_TTL` (24 h default, configurable).

## Runtimes

| Runtime           | Agent change                        | Worker rewrite                                 |
| ----------------- | ----------------------------------- | ---------------------------------------------- |
| Rented VM         | new servers only                    | yes                                            |
| Deployment server | same agent binary: new servers only | only for requests that arrive on a ws- host    |
| Instant container | new container image                 | yes                                            |
| Own machine       | when the machine updates its agent  | yes, except self-host Caddy-carried WebSockets |

## Checklist

- [x] Agent: cookies host-only, `SameSite=Strict`; drop the cookie-domain config
- [x] Agent: session expiry = min(`SESSION_TTL`, token `exp`, `sessionNotAfter`)
- [x] Agent tests through the real server handler: host-only cookies; session ends with token; fresh token re-proves
- [x] Worker: rewrite `vm_session*` Set-Cookie to host-only and expire domain-wide copies on workspace hosts (VM + Instant, 200 + 101)
- [x] Worker tests through the real entry point, incl. 101, redirect, non-session cookie control, port-host control
- [x] Docs: `architecture/security.md`, `guides/agent-sign-in.md`
- [x] Web: `useTokenRefresh` retries a failed refresh with capped backoff and refreshes on tab visible / back online when due, so a long-open tab keeps a live token now that the session ends with it
- [x] Self-host gateway: drop agent `Set-Cookie` on the node WebSocket route (`node-ws.caddy`), like the port route
- [x] Cookie rewrite edge cases unit-tested; 101 test uses a real agent's cookie-less upgrade
- [x] Follow-up idea filed for removing the agent cookie and refusing non-Worker browser routes: `01MAV3T037WVE5P7S82341Z6M1`
- [x] CodeRabbit review (6519846973) addressed: cookie scoping applied once at the proxy boundary so the Worker's own 401/404/503 and refused redirects also clear domain-wide copies; `refuseNodeRedirect` moved to `routes/workspace-node-redirect.ts` (rule 18); stale fetch no longer clears `loading`, sign-out clears it; hidden tabs do not retry (per-user token quota); agent-sign-in wording qualified for older agents
- [x] Specialist review (six reviewers on af1569399, table in PR #3306; main merged in at 93c8820c0 with no overlap in the changed code, so no re-review)
- [x] Follow-up idea filed for token-minted sign-in sessions setting the app cookie for the whole base domain: `01MAVFNBXF5CPGYPE8HE5FXGV3`

Task `01MAVESZD732PY3YHGN0EH0SYS` continued this work after the first task stopped. The staging run (fresh server, one browser tab kept open past a full token lifetime, annotated video) and the merge are recorded in PR #3306, not here, so this file does not change after the build that was verified.

## Acceptance criteria

- Session cookies have no `Domain` attribute on new agents, and on old agents behind the Worker.
- A session made from a token ends no later than that token; a fresh token starts a new one.
- A long-open tab keeps working across token expiry with no 401 on the workspace host.
- Port hosts still receive no SAM cookies and set none.
