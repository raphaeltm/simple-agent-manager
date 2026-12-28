# The workspace + menu starts invisible agent sessions on a chat's workspace

## Problem

On a workspace started from a project chat (`chatSessionId` set), `useWorkspaceTabs.ts` shows a
single **Chat** tab for that chat and no tabs for any other agent session. The **+** menu
(`WorkspaceCreateMenu.tsx`) still lists every configured agent, and choosing one starts a new
agent session (`useSessionState.ts`), which gets no tab and is not listed under **Sessions**. The
user sees nothing happen while an extra agent runs on the machine.

The extra session has no activity state, so the lookup of the newest agent session answers "not
idle (unknown)" and the chat never sleeps.

Also: renaming the linked **Chat** tab has no visible effect, because its title is fixed.

## Context

Found by the local docs reviewer while documenting terminal tabs (2026-12-22), and again on
2026-12-26 while testing PR #3289 on staging2, on cloud machines too. The Creating Workspaces guide
now tells users to use the agent entries only on workspaces no chat started. The second file
(`2026-12-26-workspace-plus-session-is-invisible`) was merged into this one on 2026-12-28. Browser
terminals were removed in #3246, so "offer only Terminal" is no longer an option.

## Acceptance Criteria

- [ ] On a chat-linked workspace the + menu offers no agents, or the session it starts is visible there
- [ ] A session without activity state does not keep an otherwise idle chat awake
- [ ] The linked Chat tab cannot be put into rename mode, or the rename shows
- [ ] Behavioral test through the real workspace page for a chat-linked workspace, and a test for the
      idle lookup
