/**
 * Removing a machine ends the chats that were open on it, and each chat says why.
 *
 * An open, quiet chat has a scheduled sleep. The finalizer read that as "sleep in flight" and kept
 * the chat `active` on a machine that no longer existed, without a word, until a later sweep
 * (reported from an own machine on 2026-12-27). The manual removal route closed no chats at all.
 *
 * Real route handlers, finalizer, migrated D1 and ProjectData object.
 */
import type { ProjectData } from '@simple-agent-manager/project-data/internal/do/index';
import { env } from 'cloudflare:test';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { nodesRoutes } from '../../src/routes/nodes';
import { REMOVED_MACHINE_NOTICE } from '../../src/services/session-sleep-deleted-workspace';
import {
  seedAgentSession,
  seedInstallation,
  seedManagedVmAbsenceProof,
  seedNode,
  seedProject,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

type Removal = 'own machine' | 'rented machine' | 'server deleted by hand';
type Snapshot = 'sleep scheduled' | 'asleep with a backup' | 'none';

function handlersFor(method: string, path: string) {
  return nodesRoutes.routes
    .filter((route) => route.method === method && route.path === path)
    .map((route) => route.handler);
}

function appFor(userId: string) {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) =>
    error instanceof AppError
      ? c.json(error.toJSON(), error.statusCode as never)
      : c.json({ error: error.message }, 500)
  );
  app.use('*', async (c, next) => {
    c.set('auth', {
      user: {
        id: userId,
        email: `${userId}@test.com`,
        name: null,
        avatarUrl: null,
        role: 'user',
        status: 'active',
      },
      session: { id: null, token: null, expiresAt: new Date(Date.now() + 60_000) },
    });
    await next();
  });
  app.delete('/nodes/:id', ...(handlersFor('DELETE', '/:id') as [never]));
  app.post(
    '/nodes/:id/manual-deletion',
    ...(handlersFor('POST', '/:id/manual-deletion') as [never])
  );
  return app;
}

async function machine(removal: Removal) {
  const prefix = crypto.randomUUID();
  const userId = `${prefix}-user`;
  const projectId = `${prefix}-project`;
  const nodeId = `${prefix}-node`;
  await seedUser(userId);
  await seedInstallation(`${prefix}-installation`, userId);
  await seedProject(projectId, userId, `${prefix}-installation`);
  await seedNode(nodeId, userId, {
    status: removal === 'own machine' ? 'running' : 'destroying',
    nodeClass: removal === 'own machine' ? 'user-owned' : 'managed',
  });
  if (removal === 'rented machine') await seedManagedVmAbsenceProof(nodeId, userId);
  if (removal === 'server deleted by hand') {
    await env.DATABASE.prepare(
      `UPDATE nodes SET runtime = 'vm', cloud_provider = 'hetzner', credential_source = 'user',
         provider_instance_id = '150100869', runtime_incarnation_id = 'incarnation' WHERE id = ?`
    )
      .bind(nodeId)
      .run();
  }
  const stub = env.PROJECT_DATA.get(
    env.PROJECT_DATA.idFromName(projectId)
  ) as DurableObjectStub<ProjectData>;
  await stub.ensureProjectId(projectId);

  const addChat = async (name: string, snapshot: Snapshot) => {
    const workspaceId = `${prefix}-${name}`;
    const chatId = await stub.createSession(workspaceId, name, null, userId);
    await stub.persistMessage(chatId, 'assistant', `Work in ${name}`, null);
    await seedWorkspace(workspaceId, nodeId, userId, {
      projectId,
      chatSessionId: chatId,
      status: snapshot === 'asleep with a backup' ? 'sleeping' : 'running',
    });
    await seedAgentSession(`${workspaceId}-agent`, workspaceId, userId);
    if (snapshot !== 'none') {
      const asleep = snapshot === 'asleep with a backup';
      const now = new Date().toISOString();
      await env.DATABASE.prepare(
        `INSERT INTO session_snapshots
           (id, project_id, workspace_id, node_id, user_id, chat_session_id, agent_session_id,
            runtime, status, degradation, manifest_r2_key, expires_at, sleeping_at, sleep_status,
            sleep_after, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'vm', ?, 'none', 'manifest', '2099-01-01T00:00:00.000Z',
                 ?, ?, ?, ?, ?)`
      )
        .bind(
          `${workspaceId}-snapshot`,
          projectId,
          workspaceId,
          nodeId,
          userId,
          chatId,
          `${workspaceId}-agent`,
          asleep ? 'available' : 'pending',
          asleep ? now : null,
          asleep ? 'sleeping' : 'scheduled',
          asleep ? null : new Date(Date.now() + 15 * 60_000).toISOString(),
          now,
          now
        )
        .run();
    }
    return chatId;
  };

  const remove = () =>
    removal === 'server deleted by hand'
      ? appFor(userId).request(
          `/nodes/${nodeId}/manual-deletion`,
          {
            method: 'POST',
            body: JSON.stringify({ confirmed: true }),
            headers: { 'Content-Type': 'application/json' },
          },
          env as unknown as Env
        )
      : appFor(userId).request(`/nodes/${nodeId}`, { method: 'DELETE' }, env as unknown as Env);

  const chat = async (chatId: string) => {
    const session = await stub.getSession(chatId);
    const { messages } = await stub.getMessages(chatId, 100);
    return {
      status: session?.status,
      messages: messages.map((message) => `${message.role}: ${message.content}`),
    };
  };
  return { stub, nodeId, addChat, remove, chat };
}

describe('removing a machine with chats on it', () => {
  it.each<Removal>(['own machine', 'rented machine', 'server deleted by hand'])(
    'ends open chats at once and says why, and leaves the others alone: %s',
    async (removal) => {
      const fixture = await machine(removal);
      const quiet = await fixture.addChat('quiet', 'sleep scheduled');
      const busy = await fixture.addChat('busy', 'none');
      const asleep = await fixture.addChat('asleep', 'asleep with a backup');
      await fixture.stub.sleepSession(asleep);
      const ended = await fixture.addChat('ended', 'none');
      await fixture.stub.stopSession(ended);
      expect((await fixture.chat(quiet)).status).toBe('active');
      const asleepBefore = await fixture.chat(asleep);
      expect(asleepBefore.status).toBe('sleeping');

      const response = await fixture.remove();
      expect(await response.json()).toEqual({ success: true });

      const notice = `system: ${REMOVED_MACHINE_NOTICE}`;
      expect(await fixture.chat(quiet)).toEqual({
        status: 'stopped',
        messages: ['assistant: Work in quiet', notice],
      });
      expect(await fixture.chat(busy)).toEqual({
        status: 'stopped',
        messages: ['assistant: Work in busy', notice],
      });
      // Its backup can still wake it on another machine.
      expect(await fixture.chat(asleep)).toEqual(asleepBefore);
      const snapshot = await env.DATABASE.prepare(
        'SELECT sleep_status, sleeping_at FROM session_snapshots WHERE chat_session_id = ?'
      )
        .bind(asleep)
        .first<{ sleep_status: string; sleeping_at: string | null }>();
      expect(snapshot).toEqual({ sleep_status: 'sleeping', sleeping_at: expect.any(String) });
      // It ended before the machine went away, so the machine is not why.
      expect(await fixture.chat(ended)).toEqual({
        status: 'stopped',
        messages: ['assistant: Work in ended'],
      });
    }
  );

  it('explains a stop once, and ends a chat that cannot take the explanation', async () => {
    const fixture = await machine('own machine');
    const explanation = { messageId: crypto.randomUUID(), content: 'Why', toolMetadata: '{}' };
    const chat = await fixture.addChat('repeated', 'none');

    expect(await fixture.stub.stopSession(chat, { explanation })).toBe(true);
    // The answer was lost and the caller tries again.
    expect(await fixture.stub.stopSession(chat, { explanation })).toBe(false);
    expect(await fixture.chat(chat)).toEqual({
      status: 'stopped',
      messages: ['assistant: Work in repeated', 'system: Why'],
    });

    // Another chat already has a message with this id, so this one cannot take it.
    const refused = await fixture.addChat('refused', 'none');
    expect(await fixture.stub.stopSession(refused, { explanation })).toBe(true);
    expect(await fixture.chat(refused)).toEqual({
      status: 'stopped',
      messages: ['assistant: Work in refused'],
    });
  });
});
