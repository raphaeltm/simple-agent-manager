/** Real route → real NodeLifecycle RPC → real D1/ProjectData, no service mocks. */
import { runInDurableObject } from 'cloudflare:test';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import { registerChatSessionControlRoutes } from '../../src/routes/chat-session-controls';
import * as projectData from '../../src/services/project-data';
import { bindings, ownerRouteApp, seed } from './helpers/deliberate-agent-resume';

describe('explicit Sleep over Workers RPC', () => {
  it('retains the designed 409 refusal across the real RPC boundary', async () => {
    const { target } = await seed(); // a stopped agent cannot be saved again
    await projectData.createSession(
      bindings,
      target.projectId,
      target.workspaceId,
      'Sleep RPC',
      null,
      target.userId,
      target.chatSessionId
    );
    const app = ownerRouteApp(target.userId);
    const routes = new Hono<{ Bindings: Env }>();
    registerChatSessionControlRoutes(routes);
    app.route('/api/projects/:projectId/sessions', routes);
    const response = await app.request(
      `/api/projects/${target.projectId}/sessions/${target.chatSessionId}/sleep`,
      { method: 'POST' },
      bindings
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'CONFLICT',
      message:
        'This workspace has no agent session to save. Start an agent before trying to sleep.',
    });
    expect(
      await projectData.getSession(bindings, target.projectId, target.chatSessionId)
    ).toMatchObject({ status: 'active' });
  });

  it('rejects calling a different node owner before running sleep', async () => {
    const { target } = await seed();
    const lifecycle = bindings.NODE_LIFECYCLE.get(
      bindings.NODE_LIFECYCLE.idFromName(`${target.nodeId}-other`)
    ) as DurableObjectStub<import('../../src/durable-objects/node-lifecycle').NodeLifecycle>;
    const refusal = await runInDurableObject(lifecycle, async (instance) => {
      try {
        await instance.sleepWorkspaceSession({
          nodeId: target.nodeId,
          workspaceId: target.workspaceId,
          userId: target.userId,
          reason: 'Wrong node control',
        });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    expect(refusal).toBe('Session sleep node identity mismatch');
  });
});
