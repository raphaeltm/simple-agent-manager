# Workspace page "Stop session" on a chat-linked workspace sends the chat session id (404)

## Problem

On the workspace page of any workspace linked to a project chat session (every Instant and task
workspace), the Sessions list shows one "Chat · active" row whose Stop control always fails with
**"Agent session not found"**. The agent is never stopped.

The web app builds that row from the chat session, not from an agent session:

- `apps/web/src/pages/workspace/useWorkspaceTabs.ts` (`workspaceTabs`): when `chatSessionId` is
  set, it emits a single `{ kind: 'chat', sessionId: chatSessionId, status: 'running' }` tab.
- `apps/web/src/components/WorkspaceSidebar.tsx` (`canStop`): the hardcoded `status: 'running'`
  shows "Stop session Chat", which calls `onStopSession(tab.sessionId)`; closing the tab does the
  same (`useWorkspaceTabs.ts`, `handleCloseWorkspaceTab`).
- `apps/web/src/pages/workspace/useSessionState.ts` (`handleStopSession`) → `stopAgentSession`
  (`apps/web/src/lib/api/workspaces.ts`) → `POST /api/workspaces/:id/agent-sessions/:sessionId/stop`
  with the **chat** session id.
- `apps/api/src/routes/workspaces/agent-sessions.ts` looks the id up in `agent_sessions.id`, finds
  nothing, and returns 404 `Agent session`. The lookup is the same on `main`.

## Context

Found on staging on 2026-09-28 while verifying PR #2173 (Instant in-place wake).

- Workspace `01M3M7ENA6Q4DYX8YRHZ6QXWN8`, chat session `783b2eaa-deaa-4f38-832a-985670001ffd`,
  agent session `01M3M7F0E8Y90ZDBA3WHJZQBW2`.
- Clicking "Stop session Chat" sent `POST .../agent-sessions/783b2eaa-.../stop` and got 404.
- The same route with the agent session id returned 200.
- The container was asleep and stayed asleep either way.

## Acceptance Criteria

- [x] The Stop control on a chat-linked workspace stops that chat's agent session. Resolve it
      through the canonical chat → agent session mapping (ProjectData `acp_sessions.chat_session_id`,
      `.claude/rules/06-technical-patterns.md` "Canonical Session Routing"), not "latest in workspace".
- [x] The row's status reflects the real agent session, not a hardcoded `running`, so a slept or
      stopped session does not offer Stop as if it were live.
- [x] A rendered behavioral test clicks Stop on a chat-linked workspace and asserts the request
      targets the agent session id, with a control for a workspace without a linked chat session.

## Research Findings (2026-12-08)

- Bug still live on `main` (`useWorkspaceTabs.ts` builds `{ kind: 'chat', sessionId: chatSessionId, status: 'running' }`).
- The canonical chat → agent session mapping is already exposed: `GET /api/projects/:projectId/sessions/:sessionId/state`
  (`apps/api/src/routes/chat-state.ts`) returns `agentSessionId` from `resolveChatAgentState()`
  (`apps/api/src/routes/chat-agent-state.ts`), which calls `listAcpSessions({ chatSessionId, limit: 1 })`
  (`packages/project-data/src/do/acp-sessions.ts`, newest by `created_at DESC, id DESC`). No API change needed.
- The ACP session id equals the D1 `agent_sessions.id` (`ensureAcpSessionWithEnv()` passes `agentSessionId` to
  `createAcpSession`, `apps/api/src/services/agent-session-acp-lifecycle.ts`), so the stop route accepts it.
- The web client already has `getChatSessionState()` (`apps/web/src/lib/api/sessions.ts`) but no TanStack query for it.
- The workspace page already polls `listAgentSessions(workspaceId)` (`useWorkspaceCore`), so the row's real status
  and hostStatus come from the matching `AgentSession` with no extra request.
- Closing the linked chat tab (`handleCloseWorkspaceTab`) and renaming it (`handleRenameWorkspaceTab`) also used the
  chat id against agent-session routes.

## Implementation Checklist

- [x] Add a TanStack query option for the chat session's agent session id (existing `/state` endpoint), env-overridable refetch backstop
- [x] Chat tab carries `agentSessionId`; linked chat row takes status/hostStatus from the matching agent session; no session → not stoppable
- [x] Sidebar Stop and tab-strip close/rename target `agentSessionId`; tab strip hides close when nothing can be stopped
- [x] ~~Invalidate the mapping query after a stop~~ Not needed: stopping keeps the same chat → agent session mapping; the row updates from the refreshed `listAgentSessions` result. A 60s backstop refetch (`VITE_WORKSPACE_CHAT_AGENT_SESSION_POLL_MS`) picks up a new agent session after a fresh-start wake.
- [x] Rendered tests: linked workspace Stop targets agent session id; unlinked control; non-running agent session offers no Stop
- [x] Playwright visual audit 375px / 1280px
- [x] Staging end-to-end Stop on a real Instant chat workspace

## Verification (2026-12-08)

- Unit: `apps/web/tests/unit/pages/workspace/workspace-linked-chat-stop.test.tsx` (5 tests; the 4 linked-chat tests fail on pre-fix code).
- Playwright: `apps/web/tests/playwright/workspace-linked-chat-stop-audit.spec.ts` (6/6 at 375x667 and 1280x800).
- Staging: real Instant chat workspace; Stop sent `POST .../agent-sessions/<agent session id>/stop` → 200, agent session `stopped`, row shows "stopped" with no Stop. Evidence in PR #3065.
