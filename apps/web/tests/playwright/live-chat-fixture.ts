import type { Page, WebSocketRoute } from '@playwright/test';

import { setupProjectChatMocks } from './audit-helpers';

/**
 * Mocks one active chat whose socket the test drives. Call it before `page.goto`; the returned
 * function gives the chat's socket once the page has opened it.
 */
export async function setupLiveChat(
  page: Page,
  chat: { projectId: string; sessionId: string; topic: string; messages: unknown[] }
): Promise<() => WebSocketRoute | undefined> {
  const { projectId, sessionId, topic, messages } = chat;
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/api\/projects\/[^/]+\/sessions\/ws/, (ws) => {
    if (new URL(ws.url()).searchParams.get('sessionId') === sessionId) socket = ws;
    ws.onMessage((raw) => {
      if (JSON.parse(String(raw)).type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    });
  });
  await setupProjectChatMocks(page, {
    projectId,
    project: {
      id: projectId,
      name: 'Stream audit',
      repository: 'example/audit',
      repoProvider: 'github',
    },
    session: {
      id: sessionId,
      workspaceId: null,
      taskId: null,
      topic,
      status: 'active',
      messageCount: messages.length,
      startedAt: Date.now() - 1000,
      lastMessageAt: Date.now(),
      createdAt: 100,
      updatedAt: 100,
      endedAt: null,
      cleanupAt: null,
      isIdle: false,
      agentCompletedAt: null,
      agentSessionId: null,
      viewerAccess: 'owner',
      agentType: 'openai-codex',
    },
    messages,
  });
  return () => socket;
}
