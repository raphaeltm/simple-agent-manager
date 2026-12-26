# Sleep button is refused while the after-turn checkpoint runs (VM)

## Problem

Pressing Sleep a few seconds after the agent answers can fail with 409 "The workspace took too
long to acknowledge sleep". Nothing is lost and trying again works, but the refusal is avoidable.

## Context

Found on staging on 2026-12-26 while stress testing PR #3283, twice on a VM. Not caused by that PR.

- After a turn the VM agent saves a checkpoint (about 20 s on the test VM). `captureSessionSnapshot`
  and `startBackgroundSessionSnapshot` (`session_snapshot_coordinator.go`) hold the workspace
  lifecycle lock for the whole capture.
- `handleHibernateAgentSession` first calls `bindHibernateRequestRuntime`
  (`session_snapshot_identity.go`), which waits for the same lock, so it cannot answer
  `accepted: false` while a checkpoint runs.
- The control plane's background request limit is 5 s
  (`DEFAULT_NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS`, `node-agent.ts`). `waitForFinalSessionSnapshot`
  turns that timeout into `hibernate_timeout` at once, although it already polls when the agent
  answers `accepted: false`.

## Acceptance Criteria

- [ ] A sleep requested during a checkpoint waits for it and then sleeps, within
      `SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS`
- [ ] An agent that never answers still ends in the existing bounded failure
- [ ] A test holds a checkpoint open, requests sleep through the real handler, then releases it
- [ ] Verified on a staging VM by sleeping within 5 s of an answer
