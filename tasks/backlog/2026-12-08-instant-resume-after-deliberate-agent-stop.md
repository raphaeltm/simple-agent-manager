# Resuming a deliberately stopped Instant agent session wedges it in `recovery`

## Problem

After an Instant (cf-container) chat's agent session is stopped on purpose
(`POST /api/workspaces/:id/agent-sessions/:agentSessionId/stop`), resuming it through the
chat-scoped route (`POST /api/projects/:p/sessions/:s/agent-sessions/:agentSessionId/resume`)
does not bring it back:

- The resume answers **409 `RUNTIME_RECOVERY_DEGRADED`** ("The Instant session could not restore
  its last safe checkpoint…").
- The agent session then stays in **`recovery`** ("Instant session interrupted; restoring the
  last safe checkpoint.") while the workspace is `running`. Observed for 4+ minutes.
- A follow-up prompt sent in that state is accepted (`202 queued`) but was not delivered within
  3 minutes.

Prompt delivery refuses a `stopped` agent session as a terminal target
(`resolveVmPromptDeliveryTarget`, `apps/api/src/services/vm-prompt-delivery-target.ts`), so
without a working resume the conversation cannot continue after a Stop.

Likely cause (unverified): `resumeOwnedAgentSession`
(`apps/api/src/routes/workspaces/agent-session-suspend-resume.ts`) sends every cf-container
resume whose session is not `running` through `resumeVmAgentContainer` (crash recovery from a
checkpoint). A deliberate stop leaves a live container with no checkpoint to restore. The gate is
deliberately wide and its comment says not to narrow it without re-checking the recovery
contract, so this needs a backend design decision.

## Context

Found on staging (`sammy.party`) on 2026-12-08 while verifying PR #3065 (workspace page Stop
targets the agent session). Reproduced 3 out of 3 times on fresh Instant Codex chats in project `hono`:

- workspace `01M9AQ0NRA8GDNC2TBSMR058HC`, agent session `01M9AQ0XMHGH0WGCWHV4B7NN98`
- workspace `01M9ASDWAHZ0BFNXMPAPSDJQJ2`, agent session `01M9ASE4BDGMS5C5HCKR0F80QH` (stuck in
  `recovery`; prompt delivery `01M9AT4D7KKYMX2ACJDD2ZA665` never delivered)

In one run a later prompt did reach the agent after the session read `running` again, so the
outcome is inconsistent, not always a wedge.

Before #3065 the workspace page Stop never worked (it sent the chat id and got 404), so this path
was not reachable from the workspace page. The project chat's own resume
(`useConnectionRecovery.beginResume`) calls the same route.

## Acceptance Criteria

- [ ] Resuming a deliberately stopped Instant agent session returns it to `running` without a
      degraded-recovery error, and the next prompt is delivered.
- [ ] Crash recovery of a dead container still restores from its checkpoint (control).
- [ ] A worker test drives the real stop route, then the real resume route, on a live Instant
      runtime fixture, and asserts the agent session is `running` and a queued prompt is
      delivered.
- [ ] Staging: stop an Instant chat's agent from the workspace page, send a follow-up, and get a
      reply.
