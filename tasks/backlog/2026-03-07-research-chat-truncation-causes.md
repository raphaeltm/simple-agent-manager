# Research: Chat Messages Appear Truncated While Agent Still Working

> **Reconciliation 2026-12-28:** B1 is fixed (#3135), and the message reporter now retries a 401 or
> 403 that comes from a proxy (#3312, part of B2). Still open: a 403 from SAM's own scope check
> still clears the outbox (`packages/vm-agent/internal/messagereport/reporter.go:436-443`), token
> renewal on Instant, B5 (`scanner.Err()` in `ordered_reader.go`), another look at B3, B4 and C3,
> and optionally C1.

> **Reconciliation 2026-10-26:** No merge since 10-12 touched B2, B5 or C1, and the 10-05 pointers
> hold (`makeTaskCompletionCallback` is `server/server.go:1449-1533`). In the 09-30 block, the A1
> socket gate and fallback poll moved to `useSessionLifecycle.ts:148,324` (#2381, #2359).

> **Reconciliation 2026-10-05:** #2224 (4f223d6fa) fixed B2's 401 case. A rejected token no longer deletes the outbox: the reporter holds rows until a renewed or re-delivered token arrives, and reports a pause longer than `MSG_AUTH_RENEWAL_WAIT` (default 15 min) (`packages/vm-agent/internal/messagereport/credential.go`, `sender.go:143-145,214-221`). VM workspace callback tokens are now renewed before they expire. Still open:
>
> - **B2, 403 case:** a node-scoped or other-workspace token gets 403 "Insufficient token scope" (`apps/api/src/routes/workspaces/_helpers.ts:338-376`). That is still terminal and clears the session outbox (`sender.go:217-221`, `messagereport/reporter.go:411-417`). See `2026-10-04-update-after-bootstrap-workspace-token-writer.md`.
> - **B2, Instant case:** Instant tokens are not renewed (`2026-10-04-instant-generation-aware-callback-token-renewal.md`). Held rows are lost if the runtime is torn down.
> - **B5:** `acp/ordered_reader.go:103-168` still never checks `scanner.Err()`.
> - **B1:** tracked in `2026-09-25-reporter-session-switch-unsent-rows.md`.
> - **B3, B4, C3:** re-verify.
> - **C1 (optional):** no outbox flush before the `awaiting_followup` callback (`server/server.go:1449-1536`).

> **Reconciliation 2026-09-30 (weekly queue audit): partially shipped; still open.**
>
> - **Shipped:** the research itself (every failure mode below is cited), plus two fixes:
>   - C2: thought and plan chunks now persist
>     (`packages/vm-agent/internal/acp/message_extract.go:178-193`).
>   - A1: the DO socket stays open while a session is active or waking, plus a fallback poll
>     (`apps/web/src/components/project-message-view/useSessionLifecycle.ts:146,315`).
> - **Still open:**
>   - B5: `packages/vm-agent/internal/acp/ordered_reader.go:98-155` never checks `scanner.Err()`;
>     a line over 10 MB ends the stream with no log (it now surfaces as EOF and crash recovery).
>   - B1: the focused fix is `tasks/backlog/2026-09-25-reporter-session-switch-unsent-rows.md`.
>   - B2 (verify): rejects are now dropped per row or per session
>     (`packages/vm-agent/internal/messagereport/sender.go:174-205`); confirm an auth
>     misconfiguration cannot silently drop a whole session. B3, B4, C3 were not re-verified.
>   - C1 (optional): no outbox flush before the `awaiting_followup` callback
>     (`packages/vm-agent/internal/server/server.go:1493-1556`).
> - **Moot/dropped:** A2, A3 and C4 went with the DO-only chat (PR #978); A4 is now sleep/wake
>   (PR #1785).

**B1 fix (2026-12-15, PR #3135):** pre-relink drain, bounded durable quarantine/export and immutable producer attribution are implemented. Automated validation and fresh-VM chat/sleep/wake staging passed: all 15 original rows survived unchanged among 23 correctly attributed rows, with no false quarantine. Release checks are tracked in the PR. See `tasks/archive/2026-09-25-reporter-session-switch-unsent-rows.md`.

## Problem Statement

Project chats sometimes appear to "end" prematurely — the last visible message is a tool call, but opening the workspace directly reveals many more messages (additional tool calls, agent responses) in the underlying ACP session. The chat UI stops updating while the agent is still actively working.

## Root Cause Analysis

There are **multiple independent failure modes** that can cause this symptom. They fall into three categories: (A) the UI stops listening too early, (B) messages fail to reach the persistence layer, and (C) messages are lost in transit.

---

## Category A: UI Stops Listening Too Early

### A1. `session.agent_completed` fires → WebSocket + polling both stop (CRITICAL)

**The most likely cause.** When the task completion callback (`POST /tasks/:id/status/callback` with `executionStep = 'awaiting_followup'`) fires, the API calls `markAgentCompleted()` on the DO session, which broadcasts `session.agent_completed` to all DO WebSocket clients. The web UI then:

1. `deriveSessionState()` returns `'idle'` (because `agentCompletedAt` is set) — `apps/web/src/components/chat/ProjectMessageView.tsx`
2. `useChatWebSocket` disconnects (gated on `session?.status === 'active'`) — `apps/web/src/hooks/useChatWebSocket.ts:263`
3. The 3-second polling fallback stops (same gate: `session.status !== 'active'`) — `ProjectMessageView.tsx:356-357`
4. The ACP WebSocket may also drop if the session state transitions further

**If the agent continues working after signaling `awaiting_followup`** (e.g., it sends the callback between turns but then processes more tool calls), those messages are persisted to the DO but the UI never polls for them.

**Key code paths:**

- Callback handler: `apps/api/src/routes/tasks.ts:727-748`
- DO broadcast: `apps/api/src/durable-objects/project-data.ts:markAgentCompleted()`
- UI gate: `apps/web/src/components/chat/ProjectMessageView.tsx:356` (`session.status !== 'active'`)
- WebSocket gate: `apps/web/src/hooks/useChatWebSocket.ts:263` (`enabled: session?.status === 'active'`)

### A2. ACP WebSocket viewer buffer full → messages silently dropped for that viewer

When the agent is streaming fast (e.g., large code output), the per-viewer send channel (256 slots, `DefaultViewerSendBuffer`) can fill up. Messages are silently dropped for that specific viewer with only a warning log.

**Key code path:** `packages/vm-agent/internal/acp/session_host.go:sendToViewer()` (line ~1475)

### A3. ACP WebSocket reconnection fails after 10 retries → permanently disconnected

If the ACP WebSocket drops and fails to reconnect within 10 attempts (exponential backoff up to 30s), the connection state becomes `'disconnected'` with no further automatic reconnection. The DO WebSocket may still be working, but ACP streaming data stops.

**Key code path:** `apps/web/src/hooks/useChatWebSocket.ts` reconnection logic

### A4. Workspace marked `stopped` → ACP connection terminates

If the workspace is stopped (idle cleanup alarm, explicit stop, or stuck-task cron), `deriveSessionState()` returns `'terminated'`, both WebSockets disconnect, and the UI shows "This session has ended."

**Key code path:** `apps/api/src/durable-objects/project-data.ts:alarm()` (line ~644) → `stopSessionInternal()`

---

## Category B: Messages Fail to Reach Persistence Layer

### B1. MessageReporter outbox cleared on warm node reuse

Before PR #3135, `SetSessionID()` cleared unsent messages when a warm workspace switched chat identity. A switch before the flush completed permanently lost those rows.

**Fix:** PR #3135 replaces deletion with pre-relink drain and durable preservation (`session_switch.go:SetSessionID`), while preserving strict callback identity checks. Staging chat/restore and stalled A→B tests passed; release evidence is tracked in that PR.

**Original key code path:** `packages/vm-agent/internal/messagereport/reporter.go:SetSessionID()`

### B2. MessageReporter batch rejected with permanent HTTP error

HTTP 400, 401, or 403 responses cause the batch to be deleted from the outbox permanently. A misconfigured callback token would cause all messages to be silently discarded.

**Key code path:** `packages/vm-agent/internal/messagereport/reporter.go:sendBatch()`

### B3. MAX_MESSAGES_PER_SESSION limit hit (10000 messages)

Once a session hits 10,000 messages in the DO, further messages in a batch are silently skipped. The reporter gets a 200 response but with `persisted < batch.length`.

**Key code path:** `apps/api/src/durable-objects/project-data.ts:persistMessageBatch()` (line ~246)

### B4. MessageReporter nil (workspace not linked to project)

If the workspace lacks `ProjectID` or `SessionID` in its config, `MessageReporter` is nil. All messages only exist in the in-memory ACP replay buffer (5000 message limit) and are never persisted to the DO.

**Key code path:** `packages/vm-agent/internal/acp/session_host.go:SessionUpdate()` (line ~1880)

### B5. Scanner buffer overflow (>10MB single line)

If the agent outputs a single line >10MB, the `bufio.Scanner` in `orderedPipe` stops scanning entirely. All subsequent messages from the agent process are lost.

**Key code path:** `packages/vm-agent/internal/acp/ordered_reader.go:96-98`

---

## Category C: Messages Lost in Transit / Timing Issues

### C1. Race: completion callback fires before outbox flush

The agent sends its last tokens, they enter the outbox, then the agent calls the `awaiting_followup` callback. The control plane schedules idle cleanup. If the outbox flush interval hasn't fired, the last batch of messages may arrive after the session transitions. The messages ARE still persisted (the DO doesn't reject messages for stopped sessions), but the UI may have already disconnected.

**Key code paths:**

- Reporter flush: `packages/vm-agent/internal/messagereport/reporter.go:flushLoop()`
- Callback: `apps/api/src/routes/tasks.ts:727`
- DO alarm: `apps/api/src/durable-objects/project-data.ts:alarm()`

### C2. ACP message types not persisted (ThoughtChunk, PlanUpdate)

Only `UserMessageChunk`, `AgentMessageChunk`, `ToolCall`, and `ToolCallUpdate` are extracted for persistence. Other ACP notification types are broadcast to live WebSocket viewers but never stored. On page reload, those items disappear.

**Key code path:** `packages/vm-agent/internal/acp/message_extract.go:ExtractMessages()`

### C3. DO broadcast with no connected WebSocket clients

If no browser tabs have a DO WebSocket connection when `broadcastEvent` fires, the live event is lost. The message is still in SQLite and will appear on next poll/load, but there's no push notification.

**Key code path:** `apps/api/src/durable-objects/project-data.ts:broadcastEvent()`

### C4. Merge filter discards ACP items older than latest DO message

The message display logic merges DO (persistent) and ACP (streaming) messages. ACP items with timestamps older than the latest DO message are filtered out. Clock skew between VM and control plane could cause valid ACP items to be discarded.

**Key code path:** `apps/web/src/components/chat/ProjectMessageView.tsx:658-710`

---

## Most Likely Explanation for the Reported Symptom

The user reports: "chat appears ended with a tool call, but opening the workspace shows more messages."

**Primary suspect: A1** — The task completion callback fires (agent signals `awaiting_followup`) while the agent is still processing. The DO WebSocket and polling stop, so the UI freezes on whatever was last displayed (often a tool call mid-stream). The agent keeps running and messages keep being persisted to the DO, but the UI never fetches them.

**Contributing factor: C1** — Even if the agent truly finished, the last batch of messages may not have been flushed from the outbox when the UI stopped polling. The messages arrive in the DO after the UI disconnected.

**Secondary suspect: A2** — During fast streaming, the viewer buffer fills and messages are dropped. The user sees a gap (tool call without its result) that makes the chat look frozen.

---

## Acceptance Criteria

- [ ] Identify all code paths where the chat UI could stop updating prematurely
- [ ] Identify all code paths where messages could be lost between VM agent and DO
- [ ] Identify all code paths where messages could be lost between DO and browser
- [ ] Rank causes by likelihood for the reported symptom
- [ ] Document findings in a task file with specific code path citations

---

## References

- `apps/web/src/components/chat/ProjectMessageView.tsx` — message display, polling, session state derivation
- `apps/web/src/hooks/useChatWebSocket.ts` — DO WebSocket connection management
- `apps/web/src/hooks/useProjectAgentSession.ts` — ACP WebSocket connection
- `apps/api/src/durable-objects/project-data.ts` — session lifecycle, message persistence, idle cleanup
- `apps/api/src/routes/tasks.ts` — task status callback, completion handling
- `packages/vm-agent/internal/acp/session_host.go` — agent process, viewer management, message broadcast
- `packages/vm-agent/internal/acp/ordered_reader.go` — stdout serialization pipe
- `packages/vm-agent/internal/acp/message_extract.go` — ACP notification filtering
- `packages/vm-agent/internal/messagereport/reporter.go` — outbox-based message persistence
