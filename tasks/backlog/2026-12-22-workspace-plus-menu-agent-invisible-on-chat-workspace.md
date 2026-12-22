# The workspace + menu starts invisible agent sessions on a chat's workspace

## Problem

On a workspace started from a project chat (`chatSessionId` set), `useWorkspaceTabs.ts` shows a
single **Chat** tab for that chat and no tabs for any other agent session. The **+** menu
(`WorkspaceCreateMenu.tsx`) still lists every configured agent, and choosing one starts a new
agent session (`useSessionState.ts`), which gets no tab and is not listed under **Sessions**. The
user sees nothing happen while an extra agent runs on the machine.

Also: renaming the linked **Chat** tab has no visible effect, because its title is fixed.

## Context

Found by the local docs reviewer while documenting terminal tabs (2026-12-22). The Creating
Workspaces guide now tells users to use the agent entries only on workspaces no chat started.

## Acceptance Criteria

- [ ] On a chat-linked workspace the + menu offers only **Terminal** (or the new agent gets a visible tab)
- [ ] The linked Chat tab cannot be put into rename mode, or the rename shows
- [ ] Behavioral test through the real workspace page for a chat-linked workspace
